"""Run the frozen AndroidWorld examiner against an isolated Android emulator."""

import argparse
from contextlib import ExitStack, contextmanager, suppress
import csv
import dataclasses
import datetime
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import random
import re
import signal
import subprocess
import sys
import tempfile
import time
import traceback
from unittest.mock import patch

# AndroidEnv merges ADB stderr into command output. Keep gRPC's native fork
# diagnostics out of directory listings, identity checks, and task validator data.
os.environ["GRPC_VERBOSITY"] = "ERROR"

import numpy as np
import grpc
from PIL import Image
from android_world import registry
from android_world.env import adb_utils, device_constants, env_launcher, json_action
from android_world.env.setup_device import apps, setup
from android_world.task_evals.information_retrieval import information_retrieval
from android_world.utils import app_snapshot, datetime_utils


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CASES = HERE / "cases.csv"
ACTOR = HERE / "gateway/client.mjs"
UPSTREAM_COMMIT = "55ddaf5edc6f6c25673aed343907d5b9dca66f84"
SCORER_TREE = "abb2a2ac7210ec13d607b598d38ce6e73baeb2be"
PLAN_SHA = "af4d51b75944a207ed15ffb5aae999f0f35c8cc8c6a14e9e2254f4e7e68240a1"
APK_SHA = "849b402f09d168ffeda029a72fd5564ed5fc3cf1ea633c52806766267d5918a6"
FINGERPRINT = "google/sdk_gphone64_arm64/emu64a:13/TE1A.240213.009/12342917:userdebug/dev-keys"
BUDGETS = {"basic": (360, 45), "challenge": (600, 75)}
FIXED_EXCLUSIONS = {"C030", "C039"}
EXPECTED_MODEL = "deepseek-flash"
APP_VERSIONS = {
    "com.example.androidworld": 1,
    "com.dimowner.audiorecorder": 926,
    "com.flauschcode.broccoli": 1020600,
    "com.android.camera2": 20002000,
    "com.android.chrome": 541412334,
    "ca.zgrs.clipper": 1,
    "com.google.android.deskclock": 74001498,
    "com.google.android.contacts": 2960682,
    "com.google.android.dialer": 11348628,
    "com.google.android.documentsui": 330543000,
    "net.cozic.joplin": 2097740,
    "net.gsantner.markor": 146,
    "de.dennisguse.opentracks": 5705,
    "net.osmand": 4613,
    "com.arduia.expense": 11,
    "code.name.monkey.retromusic": 10603,
    "com.android.settings": 33,
    "com.simplemobiletools.calendar.pro": 238,
    "com.simplemobiletools.draw.pro": 79,
    "com.simplemobiletools.gallery.pro": 396,
    "com.simplemobiletools.smsmessenger": 85,
    "org.tasks": 130605,
    "org.videolan.vlc": 13050407,
}
GATEWAY_STATUSES = {
    "completed", "timeout", "budget_exceeded", "actor_error", "environment_error",
    "tool_violation",
}


def digest(value):
    return hashlib.sha256(value).hexdigest()


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      default=encode_upstream)


def encode_upstream(value):
    if dataclasses.is_dataclass(value):
        return dataclasses.asdict(value)
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, Image.Image):
        return [value.mode, value.size, digest(value.tobytes())]
    if isinstance(value, bytes):
        return value.hex()
    if isinstance(value, (set, frozenset)):
        return sorted(value)
    raise TypeError(type(value).__name__)


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def read_json(path):
    return json.loads(path.read_text())


def save_json(path, data):
    # Keep result files readable if a run is interrupted during a write.
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     prefix=path.name + ".", delete=False) as temp:
        json.dump(data, temp, ensure_ascii=False, indent=2, allow_nan=False)
        temp.write("\n")
        temp.flush()
        os.fsync(temp.fileno())
    Path(temp.name).replace(path)

def git(directory, *args):
    return subprocess.check_output(["git", "-C", str(directory), *args],
                                   text=True, timeout=15).strip()


def public_registry():
    upstream = Path(registry.__file__).resolve().parent.parent
    if (git(upstream, "rev-parse", "HEAD") != UPSTREAM_COMMIT
            or git(upstream, "rev-parse", "HEAD:android_world") != SCORER_TREE
            or git(upstream, "status", "--porcelain", "--untracked-files=no")):
        raise RuntimeError("Use the pinned AndroidWorld checkout with clean tracked files")
    return registry.TaskRegistry().get_registry("android_world")


def create_task(public, row):
    seed = int(row["seed"])
    random.seed(seed)
    np.random.seed(seed)
    task_type = public[row["task"]]
    overrides = json.loads(row["param_overrides"])
    if not isinstance(overrides, dict):
        raise ValueError(f"Invalid overrides for {row['case_id']}")
    inputs = task_type.generate_random_params()
    unknown = overrides.keys() - inputs.keys()
    if unknown:
        raise ValueError(f"Unknown overrides on {row['case_id']}: {sorted(unknown)}")
    inputs.update(overrides)
    task = task_type(inputs)
    params = {key: value for key, value in task.params.items() if key != "seed"}
    return task, digest(canonical_json(params).encode())


def adb(args, *command, timeout=20):
    return subprocess.check_output([str(args.adb), "-s", args.serial, *command],
                                   text=True, timeout=timeout).strip()


def verify_emulator(args):
    if (adb(args, "emu", "avd", "name").splitlines()[0] != args.avd
            or adb(args, "shell", "getprop", "ro.build.version.sdk") != "33"
            or adb(args, "shell", "getprop", "ro.product.cpu.abi") != "arm64-v8a"
            or adb(args, "shell", "getprop", "sys.boot_completed") != "1"):
        raise RuntimeError(f"{args.serial} is not the named, booted API 33 ARM64 AVD")
    locale = adb(args, "shell", "getprop", "persist.sys.locale")
    locale = locale or adb(args, "shell", "getprop", "ro.product.locale")
    if locale.replace("_", "-") != "en-US":
        raise RuntimeError(f"Expected US English on {args.serial}; got {locale!r}")
    return {
        "fingerprint": adb(args, "shell", "getprop", "ro.build.fingerprint"),
        "locale": locale,
    }


@contextmanager
def support_headless_launch():
    original = adb_utils.issue_generic_request

    def issue(command, *args, **kwargs):
        if isinstance(command, list) and command[:2] == ["shell", "monkey"] and command[-1] == "1":
            command = [*command[:-1], "--pct-syskeys", "0", "1"]
        return original(command, *args, **kwargs)

    with patch.object(adb_utils, "issue_generic_request", issue):
        yield


def registered_apps(required_apps):
    mapped = []
    for app_name in required_apps:
        mapping = setup.get_app_mapping(app_name)
        if mapping is None:
            raise RuntimeError(f"There is no official setup for {app_name}")
        mapped.append(mapping)
    # The helper supplies upstream UI automation and must be prepared first.
    return [apps.AndroidWorldApp, *(item for item in mapped if item is not apps.AndroidWorldApp)]


def verify_apps(args, required_apps):
    if adb(args, "shell", "id", "-u") != "0":
        raise RuntimeError("Official AndroidWorld app snapshots require root ADB on the dedicated emulator")
    package_rows = adb(args, "shell", "pm", "list", "packages", "--show-versioncode")
    installed = dict(re.findall(r"^package:(\S+)\s+versionCode:(\d+)$", package_rows, re.MULTILINE))
    inventory = {}
    for item in registered_apps(required_apps):
        package = item.package_name()
        if package not in installed:
            raise RuntimeError(f"{item.app_name} ({package}) is absent on {args.serial}; run prepare")
        if item is not apps.ClipperApp:
            # Use the owning implementation's path so stale/missing snapshots
            # can't silently fall back to whatever was already on this device.
            snapshot = app_snapshot._snapshot_path(item.app_name)
            try:
                adb(args, "shell", "test", "-d", snapshot)
            except subprocess.CalledProcessError as error:
                raise RuntimeError(
                    f"Missing official app snapshot for {item.app_name} ({snapshot}); run prepare",
                ) from error
        inventory[package] = int(installed[package])
    if args.frozen and not matches_app_versions(inventory):
        different = sorted(
            name for name in inventory
            if inventory.get(name) != APP_VERSIONS.get(name)
        )
        raise RuntimeError(f"App versions differ from the frozen fixture: {', '.join(different)}")
    return inventory


def matches_app_versions(inventory):
    return all(APP_VERSIONS.get(name) == version for name, version in inventory.items())


def enforce_radio_baseline(args):
    # Network tasks change Wi-Fi. Restore the same initial state before and
    # after each attempt, and leave mobile data available during Wi-Fi changes.
    for service in ("wifi", "data"):
        adb(args, "shell", "svc", service, "enable")
    for _ in range(20):
        wifi = adb(args, "shell", "settings", "get", "global", "wifi_on")
        data = adb(args, "shell", "settings", "get", "global", "mobile_data")
        if wifi == "1" and data == "1":
            return
        time.sleep(0.25)
    raise RuntimeError(f"Expected Wi-Fi and mobile data to be enabled; wifi={wifi} data={data}")


def verify_budget_result(result, request):
    if result.get("status") not in GATEWAY_STATUSES:
        raise RuntimeError("Unknown actor status")
    if result.get("status") != "completed":
        return
    for field in ("actions", "toolCalls"):
        if type(result.get(field)) is not int or result[field] < 0:
            raise RuntimeError(f"Invalid actor counter {field}")
    seconds = result.get("elapsed")
    if type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds < 0:
        raise RuntimeError("Invalid actor elapsed time")
    if result["actions"] > request["max_operations"] or result.get("budgetExceeded"):
        result["status"] = "budget_exceeded"
    if seconds > request["max_seconds"]:
        result["status"] = "timeout"
    if type(result.get("final_response")) is not str:
        raise RuntimeError("Actor did not return final_response text")


def call_actor(args, episode, request, record):
    request_path = episode / "request.json"
    result_path = episode / "actor.json"
    save_json(request_path, request)
    command = ["node", str(ACTOR), "--request", str(request_path),
               "--result", str(result_path), "--config", str(args.config)]
    started = time.monotonic()
    with (episode / "actor.log").open("wb") as log:
        actor = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                 cwd=ROOT, start_new_session=True)
        try:
            record["actor_exit_code"] = actor.wait(timeout=request["max_seconds"] + 70)
        except (subprocess.TimeoutExpired, KeyboardInterrupt, SystemExit) as error:
            with suppress(ProcessLookupError):
                os.killpg(actor.pid, signal.SIGTERM)
            try:
                record["actor_exit_code"] = actor.wait(timeout=5)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(actor.pid, signal.SIGKILL)
                record["actor_exit_code"] = actor.wait()
            if not isinstance(error, subprocess.TimeoutExpired):
                raise
            record["actor_elapsed_wall_seconds"] = round(time.monotonic() - started, 3)
            return {"status": "timeout", "cleanup": False, "error": "controller watchdog exceeded"}
    record["actor_elapsed_wall_seconds"] = round(time.monotonic() - started, 3)
    if not result_path.is_file():
        raise RuntimeError("Actor exited without writing its result; see actor.log")
    result = read_json(result_path)
    if not isinstance(result, dict):
        raise RuntimeError("Actor result is not an object")
    verify_budget_result(result, request)
    if result["status"] == "completed":
        if record["actor_exit_code"] != 0:
            raise RuntimeError("Actor reported completion with a failing process exit")
        if result.get("model") != EXPECTED_MODEL:
            result["status"] = "actor_error"
            result["error"] = f"Provider model drifted from {EXPECTED_MODEL!r}"
    return result


def assess(env, task, answer):
    if isinstance(task, information_retrieval.InformationRetrieval) and answer:
        env.execute_action(json_action.JSONAction(action_type=json_action.ANSWER, text=answer))
        if env.interaction_cache != answer:
            raise RuntimeError("Official answer action did not update the interaction cache")
    reward = float(task.is_successful(env))
    if not math.isfinite(reward) or not 0 <= reward <= 1:
        raise RuntimeError(f"Invalid official reward {reward}")
    return reward


def record_failure(path, phase, error):
    with path.open("a", encoding="utf-8") as log:
        print(f"{now()} {phase}", file=log)
        traceback.print_exception(error, file=log)


def load_plan(public):
    if digest(CASES.read_bytes()) != PLAN_SHA:
        raise RuntimeError("Frozen case list SHA-256 mismatch")
    with CASES.open(encoding="utf-8", newline="") as source:
        rows = list(csv.DictReader(source))
    ids = [row["case_id"] for row in rows]
    if len(ids) != 116 or ids != sorted(set(ids)) or {row["task"] for row in rows} != public.keys():
        raise RuntimeError("Expected one frozen case for each of 116 upstream templates")
    required_apps = {"android world"}
    budget_counts = dict.fromkeys(BUDGETS, 0)
    retrieval = 0
    for row in rows:
        case_id = row["case_id"]
        if (not re.fullmatch(r"[BC][0-9]{3}", case_id)
                or row["suite"] != {"B": "basic", "C": "challenge"}[case_id[0]]
                or not re.fullmatch(r"[0-9a-f]{64}", row["request_goal_sha256"])):
            raise RuntimeError(f"Invalid frozen case or budget group: {case_id}")
        task, params_sha = create_task(public, row)
        if (params_sha != row["params_sha256"] or " ".join(task.goal.split()) != row["generated_goal"]
                or not task.app_names or " | ".join(task.app_names) != row["apps"]):
            raise RuntimeError(f"{case_id} parameters, generated goal, or apps drifted")
        required_apps.update(task.app_names)
        budget_counts[row["suite"]] += 1
        retrieval += isinstance(task, information_retrieval.InformationRetrieval)
    return rows, sorted(required_apps), {
        "plan_sha256": PLAN_SHA,
        "upstream_commit": UPSTREAM_COMMIT,
        "scorer_tree": SCORER_TREE,
        "case_count": len(rows),
        "retrieval_episodes": retrieval,
        "budgets": {suite: {"cases": budget_counts[suite], "seconds": seconds, "operations": operations}
                    for suite, (seconds, operations) in BUDGETS.items()},
    }


@contextmanager
def authenticated_grpc(args):
    if args.grpc_token_file is None:
        yield
        return
    token = args.grpc_token_file.read_text(encoding="utf-8").strip()
    if not token:
        raise RuntimeError("The emulator gRPC token file is empty")
    open_channel = grpc.secure_channel

    def connect(target, credentials, *options, **kwargs):
        if target == f"localhost:{args.grpc}":
            credentials = grpc.composite_channel_credentials(
                credentials, grpc.access_token_call_credentials(token),
            )
        return open_channel(target, credentials, *options, **kwargs)

    with patch.object(grpc, "secure_channel", connect):
        yield


def loopback_listener(port):
    try:
        listeners = subprocess.check_output(
            ["lsof", "-nP", "-Fpn", f"-iTCP:{port}", "-sTCP:LISTEN"], text=True, timeout=10,
        ).splitlines()
    except (FileNotFoundError, subprocess.CalledProcessError) as error:
        raise RuntimeError(f"Could not verify the local emulator listener on TCP {port} with lsof") from error
    pids = {line[1:] for line in listeners if line.startswith("p")}
    addresses = {line[1:] for line in listeners if line.startswith("n")}
    if len(pids) != 1 or not addresses or addresses - {f"127.0.0.1:{port}", f"[::1]:{port}"}:
        raise RuntimeError(f"Expected a single loopback-only emulator listener on TCP {port}")
    return pids.pop()


@contextmanager
def lock_device(serial):
    path = Path("/tmp") / f"abridge-android-world-{os.getuid()}-{serial}.lock"
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError(f"Another examiner is using {serial}") from error
        yield


@contextmanager
def lock_gateway_for_preparation(serial):
    path = Path("/tmp") / f"abridge-android-world-gateway-{os.getuid()}-{serial}.lock"
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError as error:
        raise RuntimeError(f"Stop the gateway for {serial} before running prepare: {path}") from error
    try:
        with os.fdopen(descriptor, "w") as lock:
            print(os.getpid(), file=lock)
        yield
    finally:
        path.unlink()


def verify_device(args):
    devices = subprocess.check_output([str(args.adb), "devices"], text=True, timeout=20)
    targets = [line.split() for line in devices.splitlines() if "\t" in line]
    if targets != [[args.serial, "device"]]:
        raise RuntimeError("The isolated ADB server must have exactly one attached emulator")
    device = verify_emulator(args)
    if args.frozen and device["fingerprint"] != FINGERPRINT:
        raise RuntimeError("Expected the pinned AndroidWorld Android 13 system image")
    if loopback_listener(args.port) != loopback_listener(args.grpc):
        raise RuntimeError("The console and gRPC ports do not belong to the same emulator")
    apk_sha = digest(args.base_apk.read_bytes())
    if args.frozen and apk_sha != APK_SHA:
        raise RuntimeError("Candidate APK differs from the frozen artifact")
    if args.mode == "prepare":
        adb(args, "install", "-r", str(args.base_apk), timeout=90)
    package_path = adb(args, "shell", "pm", "path", "dev.abridge.android")
    if not package_path.startswith("package:") or "\n" in package_path:
        raise RuntimeError("Expected a single installed aBridge candidate APK")
    installed = adb(args, "shell", "sha256sum", package_path.removeprefix("package:"))
    if not installed.startswith(apk_sha + " "):
        raise RuntimeError("Installed APK differs from the supplied APK")
    if args.mode == "run":
        config = read_json(args.config)
        identity = {"serial": args.serial, "avd": args.avd, "fingerprint": device["fingerprint"]}
        if any(config.get(key) != value for key, value in identity.items()):
            raise RuntimeError("Gateway config and examiner identify different emulators")
    return device, apk_sha


def build_request(row, task):
    goal = task.goal
    if digest(goal.encode()) != row["request_goal_sha256"]:
        raise RuntimeError("Initialized AndroidWorld goal differs from the actual recorded request")
    seconds, operations = BUDGETS[row["suite"]]
    return {
        "case_id": row["case_id"], "task": row["task"], "goal": goal,
        "max_seconds": seconds, "max_operations": operations,
        "need_answer": isinstance(task, information_retrieval.InformationRetrieval),
    }


def cleanup_episode(args, env, task, record, error_log):
    steps = []
    if task is not None and task.initialized:
        steps.append(("official_teardown", lambda: task.tear_down(env)))
    steps.extend([
        ("radio_baseline", lambda: enforce_radio_baseline(args)),
        ("home_and_cache_reset", lambda: env.reset(go_home=True)),
    ])
    for name, action in steps:
        try:
            action()
            if name == "home_and_cache_reset" and env.interaction_cache:
                raise RuntimeError("Answer cache was still populated after reset")
            record["cleanup"][name] = True
        except Exception as error:
            record["cleanup"][name] = False
            record_failure(error_log, name, error)
    return all(record["cleanup"].values())


def run_episode(args, env, public, row, episode):
    episode.mkdir()
    record = {
        "case_id": row["case_id"], "suite": row["suite"], "task": row["task"],
        "seed": int(row["seed"]), "params_sha256": row["params_sha256"], "started_at": now(),
        "success": False, "reward": None, "outcome": "setup_error", "cleanup": {},
    }
    save_json(episode / "started.json", record)
    task = None
    error_log = episode / "controller-errors.log"
    try:
        enforce_radio_baseline(args)
        env.reset(go_home=True)
        task, params_sha = create_task(public, row)
        if params_sha != row["params_sha256"]:
            raise RuntimeError("Regenerated task parameters changed")
        task.params["seed"] = int(row["seed"])
        task.set_device_time(env)
        task.initialize_task(env)
        adb_utils.launch_app(task.app_names[0], env.controller)
        request = build_request(row, task)
        record["outcome"] = "actor_error"
        record["cleanup"]["gateway_actor"] = False
        outcome = call_actor(args, episode, request, record)
        record["cleanup"]["gateway_actor"] = outcome.get("cleanup") is True
        record["outcome"] = outcome["status"]
        if outcome["status"] == "completed":
            if record["cleanup"]["gateway_actor"]:
                record["outcome"] = "grader_error"
                record["reward"] = assess(env, task, outcome["final_response"])
                record["success"] = record["reward"] == 1
                record["outcome"] = "success" if record["success"] else "goal_not_met"
            else:
                record["outcome"] = "environment_error"
    except (KeyboardInterrupt, SystemExit) as error:
        record["outcome"] = "interrupted"
        record_failure(error_log, record["outcome"], error)
        raise
    except Exception as error:
        record["error_type"] = type(error).__name__
        record_failure(error_log, record["outcome"], error)
    finally:
        record["cleanup_ok"] = cleanup_episode(args, env, task, record, error_log)
        record["ended_at"] = now()
        save_json(episode / "result.json", record)
    return record


def summarize(out, selected):
    records = []
    for row in selected:
        case_id = row["case_id"]
        result = out / "episodes" / case_id / "result.json"
        record = read_json(result) if result.is_file() else {}
        records.append({
            "case_id": case_id, "counted": case_id not in FIXED_EXCLUSIONS,
            "outcome": record.get("outcome", "not_run"), "reward": record.get("reward"),
            "cleanup_ok": record.get("cleanup_ok"),
        })
    counted = [record for record in records if record["counted"]]
    report = {
        "fixed_exclusions": sorted(FIXED_EXCLUSIONS),
        "selected": len(records), "denominator": len(counted),
        "full_credit": sum(record["reward"] == 1 for record in counted),
        "unscored": sum(record["reward"] is None for record in counted),
        "cases": records,
    }
    save_json(out / "summary.json", report)
    return report


def read_args():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("verify", help="regenerate the frozen plan offline")
    for mode in ("prepare", "run"):
        command = commands.add_parser(mode)
        command.add_argument("--adb", type=Path, required=True)
        command.add_argument("--port", type=int, required=True, help="emulator console port")
        command.add_argument("--grpc", type=int, required=True, help="emulator loopback gRPC port")
        command.add_argument("--grpc-token-file", type=Path)
        command.add_argument("--avd", required=True, help="dedicated AndroidWorldAvd-prefixed AVD")
        command.add_argument("--base-apk", type=Path, required=True)
        command.add_argument("--frozen", action="store_true",
                             help="require the original APK, emulator fingerprint, and app versions")
        command.add_argument("--case", action="append", help="restrict to this case ID, repeatable")
        if mode == "run":
            command.add_argument("--config", type=Path, required=True)
            command.add_argument("--out", type=Path, required=True, help="fresh output directory")
    args = parser.parse_args()
    if args.mode != "verify":
        if not (5554 <= args.port < 5682 and args.port % 2 == 0 and 1024 <= args.grpc <= 65535
                and args.grpc not in (args.port, args.port + 1)):
            parser.error("Choose a standard even emulator console port and a distinct loopback gRPC port")
        if not re.fullmatch(r"AndroidWorldAvd[-_A-Za-z0-9]*", args.avd):
            parser.error("Use an AndroidWorldAvd-prefixed disposable emulator")
        args.serial = f"emulator-{args.port}"
        args.adb = args.adb.resolve(strict=True)
    return args


def run_cases(args, env, public, selected):
    had_error = False
    try:
        for row in selected:
            # Upstream tasks can reuse scratch filenames.
            with tempfile.TemporaryDirectory(prefix="abridge-aw-") as scratch:
                with patch.object(tempfile, "tempdir", scratch):
                    result = run_episode(args, env, public, row, args.out / "episodes" / row["case_id"])
            print(f"{row['case_id']} {result['outcome']} reward={result['reward']}", flush=True)
            had_error |= result["outcome"] in {
                "setup_error", "actor_error", "environment_error", "grader_error", "tool_violation",
            }
            failed_cleanup = {stage for stage, ok in result["cleanup"].items() if not ok}
            known_official_failure = (
                row["case_id"] == "C039" and failed_cleanup == {"official_teardown"}
            )
            if failed_cleanup and not known_official_failure:
                raise RuntimeError("Case cleanup failed. Restore the dedicated emulator before continuing.")
    finally:
        summarize(args.out, selected)
    return int(had_error)


def run_device(args, public, required_apps, selected, plan):
    device, apk_sha = verify_device(args)
    with support_headless_launch(), authenticated_grpc(args):
        env = env_launcher.load_and_setup_env(
            console_port=args.port, grpc_port=args.grpc, adb_path=str(args.adb), freeze_datetime=False,
        )
        try:
            datetime_utils.setup_datetime(env.controller)
            device["timezone"] = adb(args, "shell", "getprop", "persist.sys.timezone")
            if device["timezone"] != "UTC":
                raise RuntimeError("Expected the official UTC emulator fixture")
            if args.mode == "prepare":
                setup.setup_apps(env, tuple(registered_apps(required_apps)))
            app_inventory = verify_apps(args, required_apps)
            device["episode_start"] = device_constants.DT.isoformat()
            manifest = {
                **plan, "android": device, "base_apk_sha256": apk_sha, "app_versions": app_inventory,
                "python_version": sys.version.split()[0], "numpy_version": np.__version__,
                "matches_original": {
                    "base_apk": apk_sha == APK_SHA,
                    "android_fingerprint": device["fingerprint"] == FINGERPRINT,
                    "app_versions": matches_app_versions(app_inventory),
                },
                "expected_model": EXPECTED_MODEL, "selected": [row["case_id"] for row in selected],
            }
            if args.mode == "prepare":
                print(json.dumps(manifest, indent=2))
                return 0
            save_json(args.out / "manifest.json", manifest)
            return run_cases(args, env, public, selected)
        finally:
            env.close()


def main():
    args = read_args()
    os.umask(0o077)
    public = public_registry()
    rows, required_apps, plan = load_plan(public)
    if args.mode == "verify":
        print(json.dumps(plan, indent=2))
        return 0
    selected = rows
    if args.case:
        if unknown := set(args.case) - {row["case_id"] for row in rows}:
            raise RuntimeError(f"Unknown frozen case IDs: {', '.join(sorted(unknown))}")
        selected = [row for row in rows if row["case_id"] in args.case]
        required_apps = sorted({"android world", *(app for row in selected for app in row["apps"].split(" | "))})
    if args.mode == "run":
        args.out = args.out.resolve()
        args.config = args.config.resolve(strict=True)
        args.out.mkdir(parents=True)
        (args.out / "episodes").mkdir()
        summarize(args.out, selected)
    with ExitStack() as locks:
        locks.enter_context(lock_device(args.serial))
        if args.mode == "prepare":
            locks.enter_context(lock_gateway_for_preparation(args.serial))
        return run_device(args, public, required_apps, selected, plan)


def terminate(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    sys.exit(main())
