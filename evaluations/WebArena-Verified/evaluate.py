"""Verify the published report or score caller-supplied WebArena-Verified artifacts."""

import argparse
from collections import Counter
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path


MANIFEST = Path(__file__).with_name("tasks.json")
SCORES = {"success": 1, "failure": 0, "error": 0}


def site_entry_url(site, origin):
    # WebArena replaces the entire entry URL with the site placeholder when scoring HAR paths.
    return origin + "/admin" if site == "shopping_admin" else origin


def read_json(path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def cases(manifest):
    ids = manifest["task_ids"]
    if len(ids) != manifest["task_count"] or len(set(ids)) != len(ids):
        raise ValueError("The task manifest contains missing or duplicate tasks")
    digest = sha256(json.dumps(ids, separators=(",", ":")).encode()).hexdigest()
    if digest != manifest["scope_sha256"]:
        raise ValueError("Task IDs differ from the manifest digest")
    return ids


def checked_score(record):
    status, score = record["status"], record["score"]
    if status not in SCORES or score != SCORES[status]:
        raise ValueError(f"Unexpected official status or score for task {record['task_id']}")
    return status


def summarize(records):
    counts = Counter(records)
    return {
        "tasks": sum(counts.values()),
        "passed": counts["success"],
        "failed": counts["failure"],
        "grading_errors": counts["error"],
    }


def report(manifest, run_path):
    run = read_json(run_path)
    dataset_fields = ("benchmark", "dataset_version", "dataset_sha256", "scope_sha256")
    if any(run[key] != manifest[key] for key in dataset_fields):
        raise ValueError("Benchmark, dataset, or task scope differs from the manifest")
    if run["scorer_revision"] != manifest["scorer_revision"] or run["scorer_checksum"] != manifest["scorer_checksum"]:
        raise ValueError("Scorer differs from the manifest")

    scope = set(cases(manifest))
    selected = run.get("selected_task_ids", manifest["task_ids"])
    if not selected or len(set(selected)) != len(selected) or not set(selected) <= scope:
        raise ValueError("Invalid task selection")
    backends = run["backends"]
    if not backends or not backends.keys() <= {"abridge", "playwright"}:
        raise ValueError("Unexpected backend")
    if "selected_task_ids" not in run and set(backends) != {"abridge", "playwright"}:
        raise ValueError("The comparison requires both backends")

    summary = {}
    for backend, data in backends.items():
        outcomes = {}
        for status in SCORES:
            for task_id in data["tasks"][status]:
                if task_id in outcomes:
                    raise ValueError(f"Duplicate {backend} result for task {task_id}")
                outcomes[task_id] = status
        if outcomes.keys() != set(selected):
            raise ValueError(f"Incomplete {backend} task coverage")
        summary[backend] = summarize(outcomes.values())
        if summary[backend] != data["summary"]:
            raise ValueError(f"Incorrect {backend} summary")
        if "peak_cny_per_million_tokens" in run:
            rates = run["peak_cny_per_million_tokens"]
            metrics = data["metrics"]
            fields = ("cache_read_tokens", "input_tokens", "output_tokens")
            if sum(metrics[k] for k in fields) != metrics["total_tokens"]:
                raise ValueError(f"Incorrect {backend} token total")
            cost = sum(metrics[k] * rates[k] for k in fields) / 1_000_000
            summary[backend]["total_tokens"] = metrics["total_tokens"]
            summary[backend]["estimated_peak_cost_cny"] = round(cost, 2)
    return summary


def open_scorer(manifest, dataset, config):
    from webarena_verified.api import WebArenaVerified
    from webarena_verified.core.utils.checksum import compute_evaluator_checksum
    from webarena_verified.types.config import WebArenaVerifiedConfig

    if compute_evaluator_checksum() != manifest["scorer_checksum"]:
        raise ValueError(f"Install the WebArena-Verified scorer at {manifest['scorer_revision']}")
    dataset = dataset.resolve(strict=True)
    if sha256(dataset.read_bytes()).hexdigest() != manifest["dataset_sha256"]:
        raise ValueError("Official dataset differs from the published digest")
    config = WebArenaVerifiedConfig.model_validate({**config, "test_data_file": dataset})
    return WebArenaVerified(config=config)


def score_artifacts(scorer, task_id, response, trace):
    result = scorer.evaluate_task(task_id=task_id, agent_response=response, network_trace=trace)
    record = {"task_id": task_id, "status": result.status.value.lower(), "score": result.score}
    checked_score(record)
    return record


def grade(manifest, args):
    if args.task_id not in cases(manifest):
        raise ValueError("Task is outside the published scope")
    scorer = open_scorer(manifest, args.dataset, read_json(args.config))
    return {
        **score_artifacts(scorer, args.task_id, args.response, args.trace),
        "scorer_package_version": version("webarena-verified"),
        "scorer_checksum": manifest["scorer_checksum"],
        "dataset_sha256": manifest["dataset_sha256"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    verify = subparsers.add_parser("report", help="Verify results and estimate cost when rates are provided")
    verify.add_argument("run", type=Path, nargs="?", default=MANIFEST.parent / "results/2026-12-13.json")
    scorer = subparsers.add_parser("grade", help="Run the pinned upstream scorer on local artifacts")
    scorer.add_argument("--task-id", type=int, required=True)
    scorer.add_argument("--config", type=Path, required=True, help="Local upstream config JSON")
    scorer.add_argument("--dataset", type=Path, required=True, help="The pinned upstream dataset")
    scorer.add_argument("--response", type=Path, required=True, help="Local agent response JSON")
    scorer.add_argument("--trace", type=Path, required=True, help="Local network HAR")
    args = parser.parse_args()

    try:
        manifest = read_json(MANIFEST)
        result = report(manifest, args.run) if args.command == "report" else grade(manifest, args)
    except (OSError, KeyError, ValueError, ImportError) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
