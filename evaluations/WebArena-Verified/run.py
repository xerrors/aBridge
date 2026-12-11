"""Run the frozen WebArena-Verified suite through aBridge and score every episode."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
from datetime import datetime, timezone
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from threading import Event
import time
from urllib.parse import urlsplit

from evaluate import MANIFEST, SCORES, cases, open_scorer, read_json, score_artifacts, summarize


START_URLS = re.compile(r"\{% for start_url in START_URLS %\}\n(.*?)\{% endfor %\}", re.DOTALL)
INFRASTRUCTURE_ATTEMPTS = 4


def upstream_file(upstream, revision, path):
    return subprocess.check_output(
        ["git", "-C", str(upstream), "show", f"{revision}:{path}"],
        encoding="utf-8",
    )


def official_prompt(upstream, revision, task, start_urls):
    name = "-".join(sorted(site.value for site in task.sites)) + ".md"
    template = upstream_file(upstream, revision, f"examples/prompts/{name}")
    template = template.replace("{{INTENT}}", task.intent)
    block = START_URLS.search(template)
    if block is None:
        raise ValueError(f"No start-URL block in the upstream prompt for {name}")
    lines = "".join(block.group(1).replace("{{ start_url }}", url) for url in start_urls)
    return START_URLS.sub(lambda _: lines.rstrip("\n"), template)


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def slot_ports(slot):
    port = urlsplit(slot["server_url"]).port
    ports = [port]
    for options in slot["site_options"].values():
        ports.extend((options["port"], options["env_ctrl_port"]))
    if any(type(port) is not int or not 1 <= port <= 65535 for port in ports):
        raise ValueError("Use explicit ports between 1 and 65535")
    return ports


@contextmanager
def reserve_slot(slot):
    lock_dir = Path(tempfile.gettempdir()) / f"abridge-webarena-{os.getuid()}"
    lock_dir.mkdir(mode=0o700, exist_ok=True)
    resources = [f"port-{port}" for port in slot_ports(slot)]
    resources.extend(
        "container-" + sha256(options["container_name"].encode()).hexdigest()
        for options in slot["site_options"].values()
    )
    with ExitStack() as files:
        for resource in sorted(resources):
            handle = files.enter_context((lock_dir / f"{resource}.lock").open("a"))
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError(f"Evaluation resource {resource} is reserved by another run") from None
        yield


def attempt_episode(index, slot, scorer, task, prompt, model, artifact):
    from agent import run_agent
    from browser import trial_browser
    from sites import reset_sites

    env = scorer.config
    reset_sites(index, env, [site.value for site in task.sites], slot["site_options"])
    with trial_browser(slot, env, artifact, task.sites):
        stats = run_agent(
            task.intent,
            prompt,
            model,
            slot["server_url"].rstrip("/") + "/mcp",
            os.environ[slot["agent_key_env"]],
            slot["device_id"],
            artifact,
        )
    score = score_artifacts(scorer, task.task_id, artifact / "agent_response.json", artifact / "network.har")
    return {**stats, **score}


def run_slot(index, queue, slot, scorer, environment, model, args, manifest, cancelled):
    from sites import cleanup_sites

    records = []
    directory = args.out / f"slot-{index}"
    directory.mkdir()
    write_json(directory / "environment.json", environment)
    with reserve_slot(slot):
        try:
            for task in queue:
                rendered = scorer.config.render_url(list(task.start_urls), task.sites, strict=True)
                urls = list(rendered)
                prompt = official_prompt(args.upstream, manifest["scorer_revision"], task, urls)
                for attempt in range(1, INFRASTRUCTURE_ATTEMPTS + 1):
                    if cancelled.is_set():
                        return records
                    if attempt > 1:
                        print(f"slot {index} task {task.task_id}: infrastructure attempt {attempt}", flush=True)
                    artifact = directory / str(task.task_id) / f"attempt-{attempt}"
                    artifact.mkdir(parents=True)
                    started = time.monotonic()
                    try:
                        record = attempt_episode(index, slot, scorer, task, prompt, model, artifact)
                    except Exception as error:
                        write_json(
                            artifact / "infrastructure-error.json",
                            {"type": type(error).__name__, "message": str(error)},
                        )
                        if attempt < INFRASTRUCTURE_ATTEMPTS:
                            continue
                        record = {"task_id": task.task_id, "status": "infrastructure_error"}
                    record.update(slot=index, attempt=attempt, elapsed_seconds=round(time.monotonic() - started, 3))
                    records.append(record)
                    write_json(artifact / "record.json", record)
                    write_json(directory / "records.json", records)
                    print(f"slot {index} task {task.task_id}: {record['status']}", flush=True)
                    break
        finally:
            cleanup_sites(index, slot["site_options"])
    return records


def prepare_slot(slot, chrome, extension):
    slot = dict(slot, chrome=chrome, extension=extension)
    url = urlsplit(slot["server_url"])
    if (url.scheme, url.netloc, url.path, url.query, url.fragment) not in (
        ("http", f"127.0.0.1:{url.port}", "", "", ""),
        ("http", f"127.0.0.1:{url.port}", "/", "", ""),
    ):
        raise ValueError("Use a disposable aBridge Server on http://127.0.0.1:<port> in each slot")
    for name in (slot["agent_key_env"], slot["device_key_env"]):
        if not os.environ.get(name):
            raise ValueError(f"Set {name} before running the evaluation")
    return slot


def slot_environment(template, slot):
    environments = {}
    for site, options in slot["site_options"].items():
        placeholder = f"__{site.upper()}__"
        environments[placeholder] = {
            **template["environments"][placeholder],
            "urls": [f"http://127.0.0.1:{options['port']}"],
            "active_url_idx": 0,
            "use_header_login": site in {"shopping", "shopping_admin", "reddit"},
        }
    return {"environments": environments}


def run(args):
    manifest = read_json(MANIFEST)
    scope = cases(manifest)
    selected = set(args.task_id or [task for _, task in scope])
    if selected - {task for _, task in scope}:
        raise ValueError("Select only task IDs in hard100.json")

    config = read_json(args.config)
    config_dir = args.config.resolve().parent
    chrome = (config_dir / config["chrome"]).resolve(strict=True)
    extension = (config_dir / config["extension"]).resolve(strict=True)
    worker_hash = sha256((extension / "worker.js").read_bytes()).hexdigest()
    if not os.environ.get(config["model"]["apiKeyEnv"]):
        raise ValueError(f"Set {config['model']['apiKeyEnv']} before running the evaluation")
    template = json.loads(upstream_file(
        args.upstream, manifest["scorer_revision"], "examples/configs/config.example.json"
    ))
    jobs = []
    for index, ids in enumerate(manifest["slots"]):
        ids = [task_id for task_id in ids if task_id in selected]
        if ids:
            slot = prepare_slot(config["slots"][index], chrome, extension)
            environment = slot_environment(template, slot)
            scorer = open_scorer(manifest, args.dataset, environment)
            tasks = [scorer.get_task(task_id) for task_id in ids]
            needed = {site.value for task in tasks for site in task.sites}
            if needed - slot["site_options"].keys():
                raise ValueError(f"Slot {index} is missing required site options")
            jobs.append((index, tasks, slot, scorer, environment))
    ports = [port for _, _, slot, _, _ in jobs for port in slot_ports(slot)]
    if len(ports) != len(set(ports)):
        raise ValueError("Slots must use separate Server, site and environment-control ports")
    names = [site["container_name"] for _, _, slot, _, _ in jobs for site in slot["site_options"].values()]
    if len(names) != len(set(names)):
        raise ValueError("Site container names must be unique across slots")

    os.umask(0o077)
    args.out.mkdir(mode=0o700, parents=True)
    started_at = datetime.now(timezone.utc).isoformat()
    cancelled = Event()
    with ThreadPoolExecutor(max_workers=len(jobs)) as workers:
        futures = [
            workers.submit(run_slot, *job, config["model"], args, manifest, cancelled)
            for job in jobs
        ]
        try:
            records = [record for future in futures for record in future.result()]
        except KeyboardInterrupt:
            cancelled.set()
            print("Waiting for active attempts to finish before cleaning up", flush=True)
            raise
    counts = summarize(row["status"] for row in records if "score" in row)
    errors = len(records) - counts["tasks"]
    report = {
        **{key: manifest[key] for key in ("benchmark", "dataset_version", "dataset_sha256", "scope_sha256")},
        "scorer": {"source_revision": manifest["scorer_revision"], "checksum": manifest["scorer_checksum"]},
        "build": {"browser_worker_sha256": worker_hash},
        "model": {"id": config["model"]["id"], "api": "OpenAI-compatible Responses"},
        "started_at": started_at,
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "selected_task_count": len(selected),
        "infrastructure_errors": errors,
        "summary": {"original": counts, "after_retries": counts},
        "tasks": {
            status: [row["task_id"] for row in records if row["status"] == status]
            for status in SCORES
        },
        "retries": [],
    }
    write_json(args.out / "run.json", report)
    print(json.dumps({"selected_task_count": len(selected), **counts, "infrastructure_errors": errors}))
    return bool(errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Local runner configuration JSON")
    parser.add_argument("--upstream", type=Path, required=True, help="Git checkout of WebArena-Verified")
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True, help="New local directory for private artifacts")
    parser.add_argument("--task-id", type=int, action="append", help="Run one or more selected tasks")
    args = parser.parse_args()
    try:
        return run(args)
    except KeyboardInterrupt:
        parser.exit(130)
    except (OSError, ImportError, KeyError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
