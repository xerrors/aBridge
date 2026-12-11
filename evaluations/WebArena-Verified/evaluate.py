"""Verify the published report or score caller-supplied WebArena-Verified artifacts."""

import argparse
from collections import Counter
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path


MANIFEST = Path(__file__).with_name("hard100.json")
SCORES = {"success": 1, "failure": 0, "error": 0}


def read_json(path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def cases(manifest):
    projection = [
        (slot, position, str(task))
        for slot, tasks in enumerate(manifest["slots"])
        for position, task in enumerate(tasks, start=1)
    ]
    digest = sha256(json.dumps(projection, separators=(",", ":")).encode()).hexdigest()
    scope = {(slot, int(task)) for slot, _, task in projection}
    if len({task for _, task in scope}) != manifest["task_count"] or len(projection) != len(scope):
        raise ValueError("The task manifest contains missing or duplicate tasks")
    if digest != manifest["scope_sha256"]:
        raise ValueError("Task IDs, slot assignment, or queue order differ from the manifest digest")
    return scope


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
    if run["scorer"]["source_revision"] != manifest["scorer_revision"]:
        raise ValueError("Scorer source revision differs from the manifest")

    original = {}
    for status in SCORES:
        for task_id in run["tasks"][status]:
            if task_id in original:
                raise ValueError(f"Duplicate result for task {task_id}")
            original[task_id] = status
    if original.keys() != {task for _, task in cases(manifest)}:
        raise ValueError("Results do not cover the complete task manifest")

    resolved = original.copy()
    retries = set()
    for row in run["retries"]:
        case = row["task_id"]
        method = row["method"]
        attempt = (case, method)
        if method not in ("regrade", "rerun") or attempt in retries or resolved.get(case) != "error":
            raise ValueError(f"Unexpected retry for task {row['task_id']}")
        retries.add(attempt)
        resolved[case] = checked_score(row)

    summary = {"original": summarize(original.values()), "after_retries": summarize(resolved.values())}
    if summary != run["summary"]:
        raise ValueError("Published summary differs from the per-task results")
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
    if args.task_id not in {task for _, task in cases(manifest)}:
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
    verify = subparsers.add_parser("report", help="Check the task scope and recalculate result counts")
    verify.add_argument("run", type=Path)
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
