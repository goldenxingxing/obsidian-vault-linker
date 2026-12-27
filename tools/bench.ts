/**
 * bench.ts — 性能测量基线（P0-1）
 *
 * 一条命令生成确定性合成 vault（中文/英文标题、标签、重复 H1 日报、多层文件夹，
 * 主题词按 Zipf 分布出现——少数泛主题大量命中，模拟真实库），跑完整 `planRun`，
 * 打印**分阶段耗时**。后续每个性能优化都对照这里的数字验收。
 *
 *   node tools/bench.ts --notes 3000
 *   node tools/bench.ts --notes 3000 --seed 42 --avg-chars 1200
 *   node tools/bench.ts --notes 6000 --json > out.json
 *
 * 计时口径：
 *   - 只有纯 core（`src/core/*`），不含 Obsidian 适配层读盘 / 写盘 IO（那两段在 adapter 侧）。
 *   - 用同步驱动 `planRun`：生成器 yield 的等待时间不会混进阶段计时。
 *   - 默认跑两轮：cold（首次，区块/索引页都要新建）与 warm（把 cold 结果写回后的稳态，
 *     区块已就位、零改动）。两个都要看：`transform`/`checkLinks` 在两种状态下成本不同。
 *   - 阶段名来自 `EngineInput.onPhase`（见 engine.ts：setup / classify / titles+summaries /
 *     matchers / entity-match / df+postings / shortest-targets / linkTargets / transform /
 *     moc / checkLinks / report）。未传 `onPhase` 时引擎零开销、输出不变。
 */

import { planRun, type EngineInput, type PlanOutput } from "../src/core/engine.ts";
import { defaultSettings } from "../src/core/settings.ts";
import { ensureDomains } from "../src/core/scope.ts";

// ---------------------------------------------------------------- 确定性随机

/** mulberry32：小而确定，同 seed 同序列 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Zipf 逆 CDF 采样器：返回 0..n-1（0 最常出现）。二分查找 */
function zipfPicker(n: number, s: number): (u: number) => number {
  const cdf = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += 1 / Math.pow(i + 1, s);
    cdf[i] = acc;
  }
  for (let i = 0; i < n; i++) cdf[i] /= acc;
  return (u) => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (u <= cdf[mid]) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
}

// ---------------------------------------------------------------- 合成词表

const CJK_A = ["缓存", "索引", "检索", "调度", "计费", "权限", "审计", "迁移", "配置", "监控", "回放", "压缩"];
const CJK_B = ["设计", "方案", "评审", "分析", "实现", "问题", "优化", "实验", "报告", "规范", "复盘", "重构"];
const LAT_A = ["cache", "queue", "index", "search", "parser", "ledger", "scheduler", "planner", "billing", "auth", "gateway", "router"];
const LAT_B = ["service", "pipeline", "protocol", "adapter", "design", "review", "audit", "migration", "benchmark", "incident", "roadmap", "snapshot"];

/** 主题词按 Zipf 排名交错排列（0 是中文「缓存设计」，1 是英文 cache-service，…共 288 个） */
function buildTopics(): string[] {
  const cjk: string[] = [];
  const lat: string[] = [];
  for (const a of CJK_A) for (const b of CJK_B) cjk.push(a + b);
  for (const a of LAT_A) for (const b of LAT_B) lat.push(`${a}-${b}`);
  const out: string[] = [];
  for (let i = 0; i < cjk.length; i++) out.push(cjk[i], lat[i]);
  return out;
}

const TOPICS = buildTopics();
const TAG_POOL = [
  "notes", "work", "research", "design", "dev", "review", "draft", "meeting", "daily", "idea",
  "todo", "reading", "later", "wip", "pinned", "reference",
  "cache", "queue", "index", "search", "billing", "auth", "gateway",
  "缓存", "设计", "评审", "分析", "优化", "实验",
];
const SUFFIXES = ["设计笔记", "评审记录", "实验报告", "调研", "复盘", "周报", "改进方案", "问题清单"];
const DIRS = [
  "projects/alpha", "projects/beta", "projects/gamma", "projects/delta",
  "research/2025", "research/2025/bench", "research/2026", "research/papers",
  "engineering/platform", "engineering/search", "engineering/infra",
  "design/ux", "design/spec",
  "meetings/weekly", "meetings/2026/06",
  "reports/2025/q4", "reports/2026/q1",
  "reading/books", "reading/papers",
];

// ---------------------------------------------------------------- 合成 vault

interface NoteSpec {
  rel: string;
  basename: string;
  title: string;
  tags: string[];
  alias: string | null;
  daily: boolean;
}

interface SyntheticVault {
  specs: NoteSpec[];
  contents: Map<string, string>;
  allFiles: string[];
  baseGenMs: number;
}

/** 文件名安全化：只留字母数字、CJK 与连字符，截断到 24 个 UTF-16 单元 */
function slug(s: string): string {
  const cleaned = s.replace(/[^A-Za-z0-9\u4e00-\u9fff]+/g, "-").replace(/^-+|-+$/g, "");
  const cut = cleaned.slice(0, 24).replace(/-+$/g, "");
  return cut === "" ? "note" : cut;
}

function isoDate(base: Date, offsetDays: number): { y: string; md: string; iso: string } {
  const d = new Date(base.getTime() + offsetDays * 86400_000);
  const y = String(d.getUTCFullYear());
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return { y, md: `${m}${dd}`, iso: `${y}-${m}-${dd}` };
}

/**
 * 生成合成 vault。确定性：只由 notes / seed / avgChars / hot 决定。
 * 结构：约 10% 日报（全部 H1 = Kalinin，同一标签 daily，复现真实库的重复标题）+ 普通笔记
 * （约 30% 标题就是一个主题词 → 标题实体共享）。
 *
 * 主题词的文档频次分布：每篇笔记抽 3–6 个「自己的主题」（Zipf），正文提及主要从自己的
 * 主题里抽（少量 3% 随机提到别的主题）——头部主题出现在约一半文档里，接近真实库的
 * 过泛主题；`--hot K` 则把 K 个最热主题硬塞进每一篇（df=N 的最坏平方场景，压测 P0-3 用）。
 */
function generateVault(notes: number, seed: number, avgChars: number, hot: number): SyntheticVault {
  const t0 = performance.now();
  const rng = mulberry32(seed);
  const pickTopic = zipfPicker(TOPICS.length, 1.1);
  const pickTag = zipfPicker(TAG_POOL.length, 1.15);
  const pickDir = zipfPicker(DIRS.length, 0.8);

  const dailyCount = Math.min(notes - 1, Math.max(1, Math.round(notes * 0.1)));
  const specs: NoteSpec[] = [];

  // 1) 先定元数据（路径 / 标题 / 标签 / 别名），正文引用其它笔记时要拿到 basename
  const dailyBase = new Date(Date.UTC(2025, 0, 1));
  for (let i = 0; i < dailyCount; i++) {
    const d = isoDate(dailyBase, i);
    const name = `D-${d.iso}`;
    const rel = `daily/${d.y}/${name}.md`;
    specs.push({ rel, basename: `${name}.md`, title: "Kalinin", tags: ["daily", "notes"], alias: null, daily: true });
  }
  for (let i = 0; i < notes - dailyCount; i++) {
    const id = i + 1;
    let title: string;
    if (rng() < 0.3) title = TOPICS[pickTopic(rng())];
    else title = `${TOPICS[pickTopic(rng())]} ${SUFFIXES[Math.floor(rng() * SUFFIXES.length)]}`;
    const tagCount = 2 + Math.floor(rng() * 3);
    const tags: string[] = [];
    for (let k = 0; k < tagCount; k++) {
      const t = TAG_POOL[pickTag(rng())];
      if (!tags.includes(t)) tags.push(t);
    }
    const alias = rng() < 0.12 ? TOPICS[pickTopic(rng())] : null;
    const dir = DIRS[pickDir(rng())];
    const basename = `${slug(title)}-${id}.md`;
    const rel = `${dir}/${basename}`;
    specs.push({ rel, basename, title, tags, alias, daily: false });
  }

  // 2) 生成正文
  const contents = new Map<string, string>();
  for (const spec of specs) {
    const target = Math.max(120, Math.round(avgChars * (spec.daily ? 0.6 : 1) * (0.7 + rng() * 0.6)));
    const parts: string[] = [];
    // 约 90% 笔记带 frontmatter
    if (rng() < 0.9) {
      const fm = ["---", `tags: [${spec.tags.join(", ")}]`];
      if (spec.alias) fm.push(`aliases: [${spec.alias}]`);
      fm.push("---", "");
      parts.push(fm.join("\n"));
    }
    parts.push(`# ${spec.title}`, "");
    // 本篇自己的主题词（3–6 个，Zipf 抽样）
    const own: string[] = [];
    const want = 3 + Math.floor(rng() * 4);
    while (own.length < want) {
      const t = TOPICS[pickTopic(rng())];
      if (!own.includes(t)) own.push(t);
    }
    // --hot K：额外把 K 个最热主题塞进每一篇（df=N，平方复杂度最坏情况）
    for (let h = 0; h < Math.min(hot, TOPICS.length); h++) {
      if (!own.includes(TOPICS[h])) own.push(TOPICS[h]);
    }
    const term = (): string => (rng() < 0.03 ? TOPICS[pickTopic(rng())] : own[Math.floor(rng() * own.length)]);
    let body = "";
    let guard = 0;
    while (body.length < target && guard++ < 400) {
      const r = rng();
      if (r < 0.42) {
        // 中文段落
        body += `围绕${term()}的${term()}做了梳理：待验证的结论已合并，后续继续跟踪${term()}的进展。\n\n`;
      } else if (r < 0.72) {
        // 英文段落
        body += `Notes on ${term()} and ${term()}: open questions recorded for follow-up on ${term()}.\n\n`;
      } else if (r < 0.84) {
        // 列表
        body += `- ${term()}：待确认\n- ${term()}：下一步\n\n`;
      } else if (r < 0.91) {
        // 代码块（summaryOf 要跳过，实体匹配照扫）
        body += "```ts\nconst cache = load(\"cache-index\"); // 缓存 设计 评审\n```\n\n";
      } else {
        // wikilink 到其它笔记（链接有效，供 checkLinks 有活干）
        const a = specs[Math.floor(rng() * specs.length)];
        const b = specs[Math.floor(rng() * specs.length)];
        body += `参见 [[${a.basename.replace(/\.md$/, "")}]]，另见 [[${b.rel.replace(/\.md$/, "")}|${b.title}]]。\n\n`;
      }
    }
    parts.push(body);
    contents.set(spec.rel, parts.join("\n"));
  }

  // 3) 附件（非 md，占 allFiles）
  const allFiles: string[] = [...contents.keys()];
  const attachments = Math.max(3, Math.round(notes * 0.02));
  for (let i = 0; i < attachments; i++) allFiles.push(`attachments/asset-${String(i + 1).padStart(4, "0")}.png`);
  allFiles.sort();

  return { specs, contents, allFiles, baseGenMs: performance.now() - t0 };
}

// ---------------------------------------------------------------- 测量与输出

interface MeasureResult {
  /** 阶段名 → 毫秒（按发生顺序） */
  phases: Array<{ name: string; ms: number }>;
  /** 外层总耗时（含全部阶段与返回对象） */
  total: number;
  plan: PlanOutput;
}

function measure(input: EngineInput): MeasureResult {
  const phases: Array<{ name: string; ms: number }> = [];
  const t0 = performance.now();
  const plan = planRun({
    ...input,
    onPhase: (name, ms) => phases.push({ name, ms }),
  });
  return { phases, total: performance.now() - t0, plan };
}

function fmtMs(ms: number): string {
  return ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2);
}

function phaseTable(res: MeasureResult): string[] {
  const sum = res.phases.reduce((a, p) => a + p.ms, 0) || 1;
  const nameW = Math.max(16, ...res.phases.map((p) => p.name.length));
  const out: string[] = [];
  out.push(`${"phase".padEnd(nameW)}  ${"ms".padStart(9)}  ${"share".padStart(6)}`);
  for (const p of res.phases) {
    out.push(`${p.name.padEnd(nameW)}  ${fmtMs(p.ms).padStart(9)}  ${((p.ms / sum) * 100).toFixed(1).padStart(5)}%`);
  }
  out.push(`${"-".repeat(nameW)}  ${"-".padStart(9)}  ${"-".padStart(6)}`);
  out.push(`${"total (measured)".padEnd(nameW)}  ${fmtMs(res.total).padStart(9)}  ${"".padStart(6)}`);
  return out;
}

interface Args {
  notes: number;
  seed: number;
  avgChars: number;
  hot: number;
  excludeTooBroad: boolean;
  json: boolean;
}

/** 输出到 stdout（仓库约定：用 process.stdout.write 而非 console.log，Obsidian 规则集不鼓励控制台日志） */
function out(line = ""): void {
  process.stdout.write(line + "\n");
}

const USAGE = `Vault Linker 性能基线（合成 vault，纯 core）

用法：
  node tools/bench.ts [--notes N] [--seed S] [--avg-chars C] [--hot K] [--exclude-too-broad] [--json]

选项：
  --notes N             笔记数（默认 3000，含约 10% 日报）
  --seed S              随机种子（默认 42；同参数结果确定）
  --avg-chars C         正文平均字符数（默认 1200）
  --hot K               额外把 K 个最热主题塞进每篇笔记（df=N 的压测，默认 0）
  --exclude-too-broad   打开 related.excludeTooBroad（过泛实体不参与打分）
  --json                输出 JSON（机器读取，便于后续 CI 门槛）
  -h, --help            显示本说明
`;

function parseArgs(argv: string[]): Args | null {
  const args: Args = { notes: 3000, seed: 42, avgChars: 1200, hot: 0, excludeTooBroad: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      out(USAGE);
      return null;
    }
    if (a === "--json") {
      args.json = true;
      continue;
    }
    if (a === "--exclude-too-broad") {
      args.excludeTooBroad = true;
      continue;
    }
    const m = /^--(notes|seed|avg-chars|hot)(?:=(.*))?$/.exec(a);
    if (!m) {
      console.error(`未知参数：${a}\n\n${USAGE}`);
      process.exitCode = 1;
      return null;
    }
    const raw = m[2] ?? argv[++i];
    const v = Number(raw);
    if (raw === undefined || !Number.isFinite(v) || v <= 0) {
      console.error(`参数 --${m[1]} 需要一个正数，收到：${String(raw)}\n`);
      process.exitCode = 1;
      return null;
    }
    if (m[1] === "notes") args.notes = Math.floor(v);
    else if (m[1] === "seed") args.seed = Math.floor(v);
    else if (m[1] === "hot") args.hot = Math.floor(v);
    else args.avgChars = Math.floor(v);
  }
  if (args.notes < 50) {
    console.error("--notes 至少 50");
    process.exitCode = 1;
    return null;
  }
  return args;
}

function summarize(plan: PlanOutput): { entities: number; avgEntities: number } {
  let total = 0;
  for (const set of plan.docEntities.values()) total += set.size;
  return {
    entities: plan.report.entityUsage.length,
    avgEntities: plan.docEntities.size === 0 ? 0 : total / plan.docEntities.size,
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args) return;

  const vault = generateVault(args.notes, args.seed, args.avgChars, args.hot);
  const s = defaultSettings();
  s.related.excludeTooBroad = args.excludeTooBroad;
  // 与 planVault 一致：零配置时按顶层文件夹自动探测领域
  ensureDomains(s, vault.allFiles);
  const today = "2026-12-26";
  const input: EngineInput = {
    settings: s,
    today,
    allFiles: vault.allFiles,
    contents: vault.contents,
  };

  // cold：首次运行（区块 / 索引页都要新建）
  const cold = measure(input);
  // warm：把 cold 的结果当作已落盘（区块就位、零改动），测稳态
  const warmContents = new Map(cold.plan.newContents);
  const warmMoc = new Map<string, string>();
  for (const [p, ch] of cold.plan.mocChanges) warmMoc.set(p, ch.new);
  const warm = measure({ ...input, contents: warmContents, mocContents: warmMoc });

  let totalChars = 0;
  for (const c of vault.contents.values()) totalChars += c.length;
  const stats = summarize(cold.plan);
  const mem = process.memoryUsage();
  const heapMB = Math.round(mem.heapUsed / (1024 * 1024));

  const payload = {
    args,
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    vault: {
      notes: vault.contents.size,
      chars: totalChars,
      allFiles: vault.allFiles.length,
      entities: stats.entities,
      avgEntitiesPerNote: Number(stats.avgEntities.toFixed(2)),
      generateMs: Number(vault.baseGenMs.toFixed(1)),
    },
    cold: {
      phases: cold.phases,
      totalMs: Number(cold.total.toFixed(1)),
      plannedChanges: cold.plan.report.plannedChanges,
      autolinks: cold.plan.report.autoLinkTotal,
      mocPlanned: cold.plan.report.mocPlanned,
    },
    warm: {
      phases: warm.phases,
      totalMs: Number(warm.total.toFixed(1)),
      plannedChanges: warm.plan.report.plannedChanges,
      autolinks: warm.plan.report.autoLinkTotal,
      mocPlanned: warm.plan.report.mocPlanned,
    },
    heapUsedMB: heapMB,
  };

  if (args.json) {
    out(JSON.stringify(payload, null, 2));
    return;
  }

  out("Vault Linker bench — 合成 vault（纯 core，不含 Obsidian 适配层读盘/写盘）");
  out(
    `node ${process.version} · ${process.platform} ${process.arch} · seed ${args.seed} · avg ${args.avgChars} chars/note` +
      (args.hot > 0 ? ` · hot ${args.hot}（df=N 压测）` : "") +
      (args.excludeTooBroad ? " · excludeTooBroad" : ""),
  );
  out(
    `notes ${vault.contents.size} · ${(totalChars / 1_000_000).toFixed(2)}M chars · allFiles ${vault.allFiles.length} · ` +
      `entities ${stats.entities} · avg ${stats.avgEntities.toFixed(1)} entities/note · generate ${fmtMs(vault.baseGenMs)} ms（不计时）`,
  );

  out("\n[cold] 首次运行（区块 / 索引页全部新建）");
  for (const l of phaseTable(cold)) out("  " + l);

  out("\n[warm] 稳态（区块已就位、零改动）");
  for (const l of phaseTable(warm)) out("  " + l);

  out(
    `\nplannedChanges cold=${cold.plan.report.plannedChanges} warm=${warm.plan.report.plannedChanges} · ` +
      `autolinks ${cold.plan.report.autoLinkTotal} · moc ${cold.plan.report.mocPlanned} · ` +
      `broken(managed/preexist) ${cold.plan.report.brokenManaged.length}/${cold.plan.report.brokenPreexist.length}`,
  );
  out(`heapUsed ${heapMB} MB`);
}

main();
