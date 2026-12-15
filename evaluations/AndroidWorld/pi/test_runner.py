"""Offline checks for the pinned examiner's request and result contracts."""

from contextlib import ExitStack
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

import runner


class ExaminerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.public = runner.public_registry()
        cls.rows, _, cls.plan = runner.load_plan(cls.public)

    def test_original_request_goals_and_budgets(self):
        ir = runner.information_retrieval
        device_methods = [
            (ir.task_eval.TaskEval, "_initialize_apps"),
            (ir.task_eval.TaskEval, "initialize_device_time"),
            (ir.calendar_utils_ir, "setup_task_state"),
            (ir.task_app_utils, "setup_task_state"),
            (ir.activity_app_utils, "setup_task_state"),
            (ir.joplin_app_utils, "setup_task_state"),
        ]
        with ExitStack() as patches:
            for owner, method in device_methods:
                patches.enter_context(patch.object(owner, method))
            for row in self.rows:
                with self.subTest(case=row["case_id"]):
                    task, _ = runner.create_task(self.public, row)
                    if isinstance(task, ir.InformationRetrieval):
                        task.params["seed"] = int(row["seed"])
                        task.initialize_task(SimpleNamespace(interaction_cache=""))
                    request = runner.build_request(row, task)
                    self.assertEqual(set(request), {
                        "case_id", "task", "goal", "max_seconds", "max_operations", "need_answer",
                    })
                    self.assertEqual(
                        (request["max_seconds"], request["max_operations"]),
                        (360, 45) if row["suite"] == "basic" else (600, 75),
                    )
        self.assertEqual(self.plan["retrieval_episodes"], 25)
        self.assertEqual(self.plan["budgets"]["basic"]["cases"], 73)
        self.assertEqual(self.plan["budgets"]["challenge"]["cases"], 43)

    def test_rejects_modified_goal_before_actor_request(self):
        row = self.rows[0]
        task, _ = runner.create_task(self.public, row)
        task.template += " Changed text."
        with self.assertRaisesRegex(RuntimeError, "recorded request"):
            runner.build_request(row, task)

    def test_grader_failure_is_unscored_and_cleanup_runs(self):
        row = self.rows[0]
        with tempfile.TemporaryDirectory() as directory:
            episode = Path(directory) / row["case_id"]
            env = MagicMock()
            env.interaction_cache = ""
            args = SimpleNamespace()
            with (patch.object(runner, "enforce_radio_baseline"),
                  patch.object(runner.adb_utils, "launch_app"),
                  patch.object(runner, "create_task") as create_task,
                  patch.object(runner, "call_actor", return_value={
                      "status": "completed", "cleanup": True, "final_response": "",
                  }),
                  patch.object(runner, "assess", side_effect=ValueError("scoring failure"))):
                task = MagicMock(goal="Frozen goal")
                task.initialized = True
                task.app_names = ["fixture"]
                create_task.return_value = (task, row["params_sha256"])
                row = {**row, "request_goal_sha256": runner.digest(task.goal.encode())}
                result = runner.run_episode(args, env, self.public, row, episode)
            self.assertEqual(result["outcome"], "grader_error")
            self.assertIsNone(result["reward"])
            self.assertTrue(result["cleanup_ok"])
            task.tear_down.assert_called_once_with(env)
            self.assertEqual(runner.read_json(episode / "result.json"), result)

    def test_summary_counts_budget_and_fixed_exclusions(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            episodes = out / "episodes"
            for case_id, outcome, reward in [("B001", "budget_exceeded", None), ("C030", "success", 1)]:
                episode = episodes / case_id
                episode.mkdir(parents=True)
                runner.save_json(episode / "result.json", {"outcome": outcome, "reward": reward})
            summary = runner.summarize(out, [{"case_id": case} for case in ["B001", "C030"]])
            self.assertEqual(summary["denominator"], 1)
            self.assertEqual(summary["full_credit"], 0)
            self.assertEqual(summary["unscored"], 1)


if __name__ == "__main__":
    unittest.main()
