/** Generate the README from recorded real-agent outcomes; never runs a model or browser. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { format as prettier, resolveConfig } from "prettier";
import androidRegression from "../docs/benchmarks/android-world-results.json" with { type: "json" };
import androidChallenge from "../docs/benchmarks/android-world-challenge-results.json" with { type: "json" };
import androidPi from "../docs/benchmarks/android-world-pi-results.json" with { type: "json" };
import suite from "./bench/agent-suite.json" with { type: "json" };
import manifest from "./bench/miniwob-agent-source.json" with { type: "json" };
import { summarizeAgent, type AgentEpisode } from "./bench/agent-metrics.js";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({ options: { check: { type: "boolean" } } });
const snapshotPath = resolve(root, "docs/benchmarks/miniwob-v2-results.json");
const snapshotText = await readFile(snapshotPath, "utf8");
type Snapshot = {
  schemaVersion: number;
  productVersion: string;
  productCommit: string;
  modelCatalogSha256: string | null;
  benchmarkFiles: Record<string, string>;
  recordedAt: string;
  upstream: { commit: string };
  environment: { cpu: string; platform: string; arch: string; chrome: string; node: string; codex: string };
  protocol: typeof suite & { mode: string; costUsd: null; retries: number };
  episodes: AgentEpisode[];
};
const snapshot = JSON.parse(snapshotText) as Snapshot;
const baseline = JSON.parse(
  await readFile(resolve(root, "docs/benchmarks/miniwob-v2-baseline.json"), "utf8"),
) as Snapshot;
const holdout = JSON.parse(
  await readFile(resolve(root, "docs/benchmarks/miniwob-v2-extra.json"), "utf8"),
) as Snapshot;
function validateSnapshot(snapshot: Snapshot, heldOut = false) {
  const expectedSeeds = heldOut ? [2] : suite.seeds;

  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.upstream.commit !== manifest.commit ||
    snapshot.protocol.mode !== (heldOut ? "real-agent-holdout" : "real-agent-public-task-subset") ||
    snapshot.protocol.costUsd !== null ||
    snapshot.protocol.retries !== 0 ||
    !Array.isArray(snapshot.episodes)
  )
    throw Error("Unsupported agent snapshot");
  for (const key of Object.keys(suite) as (keyof typeof suite)[])
    if (
      JSON.stringify(snapshot.protocol[key]) !== JSON.stringify(key === "seeds" ? expectedSeeds : suite[key])
    )
      throw Error(`Protocol mismatch: ${key}`);
  const seen = new Set<string>();
  for (const e of snapshot.episodes) {
    if (!e || typeof e !== "object") throw Error("Invalid episode");
    for (const n of [e.rawReward, e.envReward, e.officialLimitMs])
      if (n !== null && (typeof n !== "number" || !Number.isFinite(n))) throw Error("Invalid grader metric");
    if (e.usage !== null && (typeof e.usage !== "object" || Array.isArray(e.usage)))
      throw Error("Invalid usage");
    if (e.failure !== null && typeof e.failure !== "string") throw Error("Invalid failure reason");
    const id = `${e.task}:${e.seed}`;
    if (!suite.tasks.includes(e.task) || !expectedSeeds.includes(e.seed) || seen.has(id))
      throw Error("Unexpected/duplicate episode");
    seen.add(id);
    for (const key of [
      "success",
      "businessSuccess",
      "done",
      "timedOut",
      "budgetExceeded",
      "cleanup",
    ] as const)
      if (typeof e[key] !== "boolean") throw Error(`Invalid outcome: ${key}`);
    for (const n of [e.toolCalls, e.toolViolations, ...(e.elapsedMs === null ? [] : [e.elapsedMs])])
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw Error("Invalid episode metric");
    if (
      e.businessSuccess !== (e.done && e.rawReward === 1) ||
      e.success !==
        (e.businessSuccess &&
          e.exitCode === 0 &&
          !e.timedOut &&
          !e.budgetExceeded &&
          e.toolViolations === 0) ||
      e.success !== (e.failure === null)
    )
      throw Error("Inconsistent outcome");
    if (e.usage) {
      const reasoning = e.usage.reasoningTokens;
      if (reasoning !== null && (!Number.isSafeInteger(reasoning) || reasoning < 0))
        throw Error("Invalid reasoning count");
      for (const n of [e.usage.inputTokens, e.usage.cachedInputTokens, e.usage.outputTokens])
        if (!Number.isSafeInteger(n) || n < 0) throw Error("Invalid token count");
      if (e.usage.cachedInputTokens > e.usage.inputTokens) throw Error("Invalid cached token count");
    }
  }
  if (seen.size !== suite.tasks.length * expectedSeeds.length) throw Error("Incomplete suite");
}
validateSnapshot(snapshot);
validateSnapshot(baseline);
validateSnapshot(holdout, true);
if (
  !snapshot.modelCatalogSha256 ||
  snapshot.modelCatalogSha256 !== baseline.modelCatalogSha256 ||
  snapshot.modelCatalogSha256 !== holdout.modelCatalogSha256
)
  throw Error("Comparison requires the same frozen model catalog");
if (
  JSON.stringify(snapshot.environment) !== JSON.stringify(baseline.environment) ||
  JSON.stringify(snapshot.benchmarkFiles) !== JSON.stringify(baseline.benchmarkFiles)
)
  throw Error("Before/after comparison requires the same environment and benchmark adapter");
const baselineRows = summarizeAgent(baseline.episodes, suite.tasks);
const previousSuccess = baseline.episodes.filter((e) => e.success).length;
const heldSuccess = holdout.episodes.filter((e) => e.success).length;
const rows = summarizeAgent(snapshot.episodes, suite.tasks);
const total = summarizeAgent(
  snapshot.episodes.map((e) => ({ ...e, task: "all" })),
  ["all"],
)[0]!;
const history = await Promise.all(
  [
    { version: "早期0.4.12原始基线（不同配置）", file: "miniwob-agent-results.json" },
    { version: "清理Docker后历史重跑（不同配置）", file: "miniwob-clean-host-results.json" },
    { version: "本轮stage1基线", file: "miniwob-v2-stage1-baseline.json" },
    { version: "本轮stage1候选原始判分", file: "miniwob-v2-stage1-results.json" },
    { version: "本轮stage1候选全量重解析", file: "miniwob-v2-stage1-rescored.json" },
    { version: "整合0.4.16前的0.4.14完整修复版", file: "miniwob-v2-premerge-results.json" },
  ].map(async (entry) => {
    const data = JSON.parse(await readFile(resolve(root, "docs/benchmarks", entry.file), "utf8")) as Snapshot;
    validateSnapshot(data);
    return { ...entry, data };
  }),
);
const casePolicy = JSON.parse(await readFile(resolve(root, "tools/bench-case-policy.json"), "utf8")) as {
  version: string;
  exclusionReasons: { id: string; definition: string }[];
  neverExcludeFor: string[];
  exclusions: { group: "paired" | "extra"; task: string; seed: number; reason: string; evidence: string }[];
};
const allowedReasons = new Set([
  "source_integrity_violation",
  "task_not_initialized",
  "undeclared_external_prerequisite",
  "outside_declared_task_scope",
]);
if (casePolicy.version !== "task-validity-v1" || !Array.isArray(casePolicy.exclusions))
  throw Error("Invalid case validity policy");
const allCases = [
  ...snapshot.episodes.map((e) => ({ ...e, group: "paired" as const })),
  ...holdout.episodes.map((e) => ({ ...e, group: "extra" as const })),
];
const exclusionKeys = new Set<string>();
for (const exclusion of casePolicy.exclusions) {
  const key = `${exclusion.group}:${exclusion.task}:${exclusion.seed}`;
  if (
    !allCases.some((e) => `${e.group}:${e.task}:${e.seed}` === key) ||
    exclusionKeys.has(key) ||
    !allowedReasons.has(exclusion.reason) ||
    typeof exclusion.evidence !== "string" ||
    !exclusion.evidence.trim()
  )
    throw Error("Exclusion requires a unique existing case, permitted reason and independent evidence");
  exclusionKeys.add(key);
}
const reports = [false, true].map((filtered) => {
  const cases = filtered
    ? allCases.filter((e) => !exclusionKeys.has(`${e.group}:${e.task}:${e.seed}`))
    : allCases;
  const lines = [
    `# ${filtered ? "按任务标准审核后的报告" : "全量案例报告"}`,
    "",
    filtered
      ? `审核按 ${casePolicy.version} 执行，本轮排除 ${casePolicy.exclusions.length} 例。`
      : `本表列出每次最终尝试，包括失败、超时和采集异常。审核规则版本为 ${casePolicy.version}。`,
    "",
    "| 集合 | 严格成功 / 分母 |",
    "| --- | --- |",
    ...(["paired", "extra"] as const).map((group) => {
      const es = cases.filter((e) => e.group === group);
      return `| ${group === "paired" ? "主对照 seed 0/1" : "额外 seed 2"} | ${es.filter((e) => e.success).length}/${es.length} |`;
    }),
    "",
    "两侧使用相同的模型目录和评测器。网络、模型响应和工具等待都计入端到端时间。超时按失败计入分母，即使原始奖励未知。判定任务未初始化时，以 Agent 动作前取得的独立证据为准。判分采集异常另行记录。",
    "",
    "| 集合 | 任务 | seed | 严格成功 | 原始奖励 | 失败记录 | 标准审核 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...cases.map((e) => {
      const ex = casePolicy.exclusions.find(
        (x) => x.group === e.group && x.task === e.task && x.seed === e.seed,
      );
      return `| ${e.group} | ${e.task} | ${e.seed} | ${e.success ? "是" : "否"} | ${e.rawReward ?? "未知"} | ${e.failure ?? "—"}${e.timedOut ? "（已超时）" : ""} | ${ex ? ex.reason : "符合，保留"} |`;
    }),
    "",
    "## 历史运行",
    "",
    "| 版本 | 全量严格成功 | 原始数据 |",
    "| --- | --- | --- |",
    `| 0.4.14启动修复后基线 | ${previousSuccess}/${baseline.episodes.length} | [基线](miniwob-v2-baseline.json) |`,
    ...history.map(
      (h) =>
        `| ${h.version} | ${h.data.episodes.filter((e) => e.success).length}/${h.data.episodes.length} | [逐次结果](${h.file}) |`,
    ),
    `| 当前版本 | ${total.succeeded}/${snapshot.episodes.length} | [逐次结果](miniwob-v2-results.json) |`,
    "",
    "历史运行和额外种子各自统计。第一阶段原始得分为 8/12，其中一例的 CLI 诊断消息被误判为越权。重新解析完整日志后，得分为 9/12，分母仍为 12。[修正记录](miniwob-v2-stage1-adjudication.json)",
    "",
    "## 剔除清单",
    "",
    ...(casePolicy.exclusions.length
      ? casePolicy.exclusions.map((x) => `- ${x.group}/${x.task}/${x.seed}：${x.reason}；证据：${x.evidence}`)
      : ["本轮所有任务均保留。"]),
    "",
    "## 审核标准",
    "",
    ...casePolicy.exclusionReasons.map((r) => `- ${r.id}：${r.definition}`),
    "",
    "在本机运行固定版本的上游任务，保留原有日期范围与界面。任务难度、语义标注缺失和工具能力不足均记录在试验结果中。",
    "",
    "[原始逐次结果](miniwob-v2-results.json) · [额外种子结果](miniwob-v2-extra.json) · [通用修复报告](browser-reliability-v2.md)",
    "",
    "本次测量覆盖一个模型和这组适配任务。评测范围和复现方式见 [MiniWoB++ 方法](miniwob.md)。",
  ];
  return { name: filtered ? "cases-conforming.md" : "cases-all.md", text: lines.join("\n") };
});
const env = snapshot.environment;
const fmt = (n: number | null) => (n === null ? "—" : (n / 1000).toFixed(1));
const content = [
  "<!-- benchmark:miniwob:start -->",
  "",
  `使用 **${suite.requestedModel}（${suite.reasoningEffort}）** 运行 MiniWoB++ 适配任务，共完成 **${total.succeeded}/${total.episodes}（${((100 * total.succeeded) / total.episodes).toFixed(1)}%）**。任务、种子和预算在运行前确定，每例运行一次。`,
  "",
  `主对照使用种子 0 和 1，基线完成 **${previousSuccess}/${baseline.episodes.length}**，修复后完成 **${total.succeeded}/${total.episodes}**。基线已包含浏览器启动修复。两侧使用相同的模型目录、评测器、任务提示和预算。额外种子 2 单独运行，完成 **${heldSuccess}/${holdout.episodes.length}**。审核排除 **${casePolicy.exclusions.length}** 例。`,
  "",
  "![浏览器工具优化前后对照](docs/benchmarks/miniwob-v2-comparison.svg)",
  "",
  "| 任务 | 修复前 | 修复后 | Agent P50（秒） | 工具调用总数 | 已知输入 / 输出 tokens | 用量覆盖 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map(
    (r) =>
      `| \`${r.task}\` | ${baselineRows.find((b) => b.task === r.task)!.succeeded}/${r.episodes} | ${r.succeeded}/${r.episodes} | ${fmt(r.agentP50Ms)} | ${r.toolCalls} | ${r.knownInputTokens} / ${r.knownOutputTokens} | ${r.usageEpisodes}/${r.episodes} |`,
  ),
  "",
  `每例限 ${suite.episodeLimitMs / 1000} 秒和 ${suite.maxToolCalls} 次工具调用，并发 ${suite.concurrency}。Agent 可以通过 DOM 和截图观察页面，也可以读取、操作和等待。P50 从 CLI 启动开始计时，包含模型调用及已启动的失败任务。表中的 token 是已报告样本的合计，输入包含缓存。缺少用量的样本记为未知。`,
  "",
  `失败分类：${
    Object.entries(total.failures)
      .map(([k, v]) => k + " × " + v)
      .join("；") || "无"
  }。用量覆盖 ${total.usageEpisodes}/${total.episodes}，会话清理 ${total.cleaned}/${total.episodes}。`,
  "",
  "两侧都通过 CLI 参数加载同一份从缓存逐字复制的模型目录，以避开目录刷新超时。实际耗时仍会随模型服务和网络变化。",
  "",
  `模型目录的 SHA-256 为 \`${snapshot.modelCatalogSha256}\`。`,
  "",
  `测量版本为 v${snapshot.productVersion}（${snapshot.productCommit.slice(0, 7)}）。环境为 ${env.cpu} / ${env.platform} ${env.arch} / ${env.chrome} / Node ${env.node} / ${env.codex}，记录于 ${snapshot.recordedAt}。`,
  "",
  "结果对应 Chrome 扩展上的 6 类适配任务，每类 2 个种子，采用这里列出的时间预算。早期固定策略的 30/30 见执行链冒烟记录。[评测方法](docs/benchmarks/miniwob.md) · [工具修复报告](docs/benchmarks/browser-reliability-v2.md) · [全量报告](docs/benchmarks/cases-all.md) · [标准审核报告](docs/benchmarks/cases-conforming.md) · [逐次实测数据](docs/benchmarks/miniwob-v2-results.json)",
  "",
  "```sh",
  "npm run benchmark:miniwob",
  "```",
  "<!-- benchmark:miniwob:end -->",
].join("\n");
for (const report of reports) {
  const file = resolve(root, "docs/benchmarks", report.name);
  const content = await prettier(report.text, { ...(await resolveConfig(file)), filepath: file });
  if (values.check) {
    if (content !== (await readFile(file, "utf8"))) throw Error(`Case report stale: ${report.name}`);
  } else await writeFile(file, content);
}
function validateAndroidSummary(run: typeof androidRegression | typeof androidChallenge) {
  const passed = run.episodes.filter((episode) => episode.success).length;
  const total = run.episodes.length;
  if (total === 0 || passed !== run.summary.passed || total !== run.summary.total)
    throw Error("Inconsistent AndroidWorld summary");
}
validateAndroidSummary(androidRegression);
validateAndroidSummary(androidChallenge);

const piPaperTags = [
  { key: "data_entry", name: "Data Entry", label: "数据录入" },
  { key: "screen_reading", name: "Screen Reading", label: "屏幕内容读取" },
  { key: "search", name: "Search", label: "搜索" },
  { key: "information_retrieval", name: "Information Retrieval", label: "信息检索" },
  { key: "data_edit", name: "Data Edit", label: "数据编辑" },
  { key: "complex_ui_understanding", name: "Complex UI", label: "复杂界面理解" },
  { key: "repetition", name: "Repetition", label: "重复操作" },
  { key: "multi_app", name: "Multi App", label: "跨应用操作" },
  { key: "transcription", name: "Transcription", label: "内容转录" },
  { key: "requires_setup", name: "Requires Setup", label: "前置环境设置" },
  { key: "math_counting", name: "Math Counting", label: "计算与计数" },
  { key: "verification", name: "Verification", label: "结果核验" },
  { key: "memorization", name: "Memorization", label: "信息记忆" },
];
const piKnownTags = new Set([...piPaperTags.map(({ key }) => key), "parameterized", "game_playing"]);
const piCases = androidPi.cases;
const piExclusions = Object.keys(androidPi.fixedExclusions).sort();
const piScored = piCases.filter(({ id }) => !Object.hasOwn(androidPi.fixedExclusions, id));
if (
  piCases.length !== 116 ||
  new Set(piCases.map(({ id }) => id)).size !== piCases.length ||
  new Set(piCases.map(({ task }) => task)).size !== piCases.length ||
  piCases.some(
    ({ id, task, taskType }) =>
      typeof id !== "string" ||
      id.trim() === "" ||
      typeof task !== "string" ||
      task.trim() === "" ||
      (taskType !== "TC" && taskType !== "IR"),
  ) ||
  piExclusions.join(",") !== "C030,C039" ||
  piScored.length !== 114
)
  throw Error("Inconsistent AndroidWorld Pi coverage");

for (const { id, tags, environmentRecovered, outcome } of piCases) {
  if (!Array.isArray(tags) || new Set(tags).size !== tags.length || tags.some((tag) => !piKnownTags.has(tag)))
    throw Error(`Invalid AndroidWorld Pi tags: ${id}`);
  if (
    (environmentRecovered === 1 && outcome === "success") ||
    (environmentRecovered === 0 && outcome === "goal_not_met") ||
    (environmentRecovered === null && outcome === "budget_exceeded")
  )
    continue;
  throw Error(`Inconsistent AndroidWorld Pi outcome: ${id}`);
}

function piScore(episodes: typeof piCases) {
  const passed = episodes.filter(({ environmentRecovered }) => environmentRecovered === 1).length;
  return {
    count: `${passed}/${episodes.length}`,
    rate: `${((100 * passed) / episodes.length).toFixed(2)}%`,
  };
}
const piTotalScore = piScore(piScored);
const piUnlabeledScored = piScored.filter(
  ({ tags }) => !piPaperTags.some(({ key }) => tags.includes(key)),
).length;
const piTagRows = piPaperTags.map(({ key, name, label }) => {
  const templates = piCases.filter(({ tags }) => tags.includes(key)).length;
  const scored = piScored.filter(({ tags }) => tags.includes(key));
  if (scored.length === 0) throw Error(`No scored AndroidWorld Pi tasks for tag: ${key}`);
  const score = piScore(scored);
  return `| ${name} | ${label} | ${templates} | ${score.count} | ${score.rate} |`;
});
const androidPiResultsLink = "[逐题数据](docs/benchmarks/android-world-pi-results.json)";
const androidPiReproduction = {
  guide: { label: "如何复现", path: "docs/benchmarks/android-world-pi-reproduction.md" },
  prompt: { label: "中文系统 Prompt", path: "tools/android-world/pi-system-prompt.txt" },
  caseInputs: { label: "116 题输入", path: "tools/android-world/pi/cases.csv" },
  runner: { label: "Pi 运行代码", path: "tools/android-world/pi/run.mjs" },
};
const androidPiReproductionLinks = Object.values(androidPiReproduction)
  .map(({ label, path }) => `[${label}](${path})`)
  .join(" · ");
const androidPiReport = [
  "<!-- benchmark:android-world:start -->",
  "",
  "AndroidWorld 评估 Agent 在 Android 应用里完成操作和回答问题的能力，例如移动音频文件，或查询 OpenTracks 中本周某类活动的次数。",
  "",
  `2026 年 12 月 14 日，历史内部 aBridge 候选版在三台 Android 13 模拟器上使用 Pi 1.9.0 和 DeepSeek V4.1 Flash，覆盖 AndroidWorld 全部 ${piCases.length} 个官方任务模板，每个模板运行 1 个用例。`,
  "",
  `首次执行为 **92/114（80.70%）**，环境故障恢复后为 **${piTotalScore.count}（${piTotalScore.rate}）**。官方评分为 1 的用例计为通过。两道已知环境故障题（${piExclusions.join("、")}）事先排除计分，其余用例仅在环境故障时重试。[评测报告（含任务类型统计）](docs/benchmarks/android-world-pi.md) · ${androidPiResultsLink}`,
  "",
  androidPiReproductionLinks,
  "",
  `下表按论文 Figure 2(c) 的 13 个能力标签排列。每道题可有多个标签，分项不能相加。${piScored.length} 道计分题中，有 ${piUnlabeledScored} 道未标注下表中的任何标签，仍计入总成绩。[AndroidWorld 论文](https://arxiv.org/pdf/2405.14573#page=5)`,
  "",
  "| 官方标签 | 中文名称 | 题目数 | 通过 / 计分 | 通过率 |",
  "| --- | --- | ---: | ---: | ---: |",
  ...piTagRows,
  "",
  "<details>",
  "<summary>复现步骤</summary>",
  "",
  `1. 按[复现指南](${androidPiReproduction.guide.path})安装依赖、构建待测 APK 并准备专用 Android 模拟器。`,
  "2. 从仓库根目录运行 `python tools/android-world/pi/runner.py verify`，离线校验全部 116 题。",
  "3. 按指南执行 `prepare`、启动网关，再执行 `run`。在 `prepare` 和 `run` 都加 `--case B010` 可试跑一题，省略该参数则跑全量。试跑和全量运行均调用 DeepSeek API 并产生费用。",
  "4. 在运行输出目录的 `summary.json` 查看官方评分汇总。",
  "",
  "</details>",
  "",
  "<!-- benchmark:android-world:end -->",
].join("\n");

const coverage = [
  "<!-- benchmark:coverage:start -->",
  "",
  "| 客户端 | 公开 Agent 任务 | 已验证的范围 | 证据 |",
  "| --- | --- | --- | --- |",
  `| **Chrome 扩展** | MiniWoB++ **${total.succeeded}/${total.episodes}** | 实际 Chrome 扩展，${suite.tasks.length} 类网页任务 | [方法](docs/benchmarks/miniwob.md) · [数据](docs/benchmarks/miniwob-v2-results.json) |`,
  `| **Android 历史内部候选版** | AndroidWorld **${piTotalScore.count}（${piTotalScore.rate}）** | 三台 Android 13 模拟器，覆盖 ${piCases.length} 个官方任务模板 | [评测报告](docs/benchmarks/android-world-pi.md) · ${androidPiResultsLink} |`,
  "| **macOS App** | 暂无公开任务分数 | 原生 App 构建、设备连接与执行回归 | [原生验证](tools/README.md) |",
  "| **Windows 客户端预览** | 暂无公开任务分数 | Windows x64 CI 验包，覆盖设备绑定、权限控制、Shell 和文件操作 | [Windows 验证](docs/windows-client.md#验证) |",
  "| **Linux CLI** | 暂无公开任务分数 | amd64 / arm64 CI，真实 Server 联调覆盖 Shell 和文件工具 | [Linux 验证](apps/linux-client/README.md) |",
  "",
  "<!-- benchmark:coverage:end -->",
].join("\n");

const path = resolve(root, "README.md");
const original = await readFile(path, "utf8");
const block = /<!-- benchmark:miniwob:start -->[\s\S]*?<!-- benchmark:miniwob:end -->/;
const coverageBlock = /<!-- benchmark:coverage:start -->[\s\S]*?<!-- benchmark:coverage:end -->/;
const androidPiBlock = /<!-- benchmark:android-world:start -->[\s\S]*?<!-- benchmark:android-world:end -->/;
if (!block.test(original) || !coverageBlock.test(original) || !androidPiBlock.test(original))
  throw Error("README benchmark markers missing");
const updated = await prettier(
  original.replace(coverageBlock, coverage).replace(block, content).replace(androidPiBlock, androidPiReport),
  {
    ...(await resolveConfig(path)),
    filepath: path,
  },
);
if (values.check) {
  if (updated !== original) throw Error("README benchmark table is stale; run npm run benchmark:report");
  const { prompt, caseInputs } = Object.fromEntries(
    await Promise.all(
      Object.entries(androidPiReproduction).map(async ([key, { path }]) => {
        const contents = await readFile(resolve(root, path));
        if (contents.length === 0) throw Error(`Empty AndroidWorld Pi reproduction file: ${path}`);
        return [key, contents] as const;
      }),
    ),
  );
  if (
    createHash("sha256").update(prompt).digest("hex") !==
    "5d87fd2da65e33b835579977ded652b3244b5e35fcfebcce6c45851b96ac065d"
  )
    throw Error("AndroidWorld Pi system prompt differs from the evaluated prompt");
  if (
    createHash("sha256").update(caseInputs).digest("hex") !==
    "af4d51b75944a207ed15ffb5aae999f0f35c8cc8c6a14e9e2254f4e7e68240a1"
  )
    throw Error("AndroidWorld Pi inputs differ from the evaluated case manifest");
  const resultTasks = new Map(piCases.map(({ id, task }) => [id, task]));
  const [, ...inputRows] = caseInputs.toString("utf8").trimEnd().split("\n");
  for (const row of inputRows) {
    // The frozen case manifest starts each row with unquoted id, suite, difficulty and task fields.
    const [id, , , task] = row.split(",", 4);
    if (resultTasks.get(id) !== task) throw Error(`AndroidWorld Pi inputs do not match report case: ${id}`);
    resultTasks.delete(id);
  }
  if (resultTasks.size !== 0)
    throw Error("AndroidWorld Pi report has cases missing from the frozen input manifest");
  const digest = createHash("sha256");
  for (const name of ["miniwob-v2-baseline.json", "miniwob-v2-results.json", "miniwob-v2-extra.json"])
    digest.update(await readFile(resolve(root, "docs/benchmarks", name)));
  const chart = await readFile(resolve(root, "docs/benchmarks/miniwob-v2-comparison.svg"), "utf8");
  if (!chart.includes(`abridge-input-sha256:${digest.digest("hex")}`))
    throw Error("Benchmark chart is stale; run tools/bench-plot.py after formatting the result snapshots");
  console.log(
    `Verified README against ${snapshot.episodes.length} Chrome, ${piCases.length} AndroidWorld Pi, and ${androidRegression.episodes.length + androidChallenge.episodes.length} historical Android episodes`,
  );
} else {
  for (const name of ["miniwob-v2-baseline.json", "miniwob-v2-results.json", "miniwob-v2-extra.json"]) {
    const file = resolve(root, "docs/benchmarks", name);
    await writeFile(
      file,
      await prettier(await readFile(file, "utf8"), { ...(await resolveConfig(file)), filepath: file }),
    );
  }
  await writeFile(path, updated);
}
