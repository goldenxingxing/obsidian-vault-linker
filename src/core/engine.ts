/**
 * engine.ts — 编排：plan → (由 adapter 执行 apply) → verify
 *
 * 纯函数：输入"文件集合 + 内容"，输出"要写什么 + 运行报告"，不碰任何 IO。
 * 这样同一套引擎可以：
 *   ① 在 Node 里对 vault 副本跑（测试、调试）
 *   ② 被 Obsidian 插件调用（写盘走 vault.process）
 *   ③ 被 CLI 调用（Obsidian 没开时的兜底）

 */

import type { DomainRule, Settings } from "./settings.ts";
import { pySort } from "./pycompat.ts";
import { classify } from "./classify.ts";
import { collectInScope } from "./scope.ts";
import { titleOf, summaryOf, displayNames, wikilink, wikilinkT, fillTemplate, dedupeDisplays, shortestTargets, collapseDisplays } from "./text.ts";
import { appendEndBlock, blockSeparator, stripAllBlocks } from "./blocks.ts";
import { isOptedOut, isPluginDataFile } from "./frontmatter.ts";
import { buildEntityMatchers, entitiesOf, entitySourceDoc, entityText, pathSegmentsOf, type EntityMatcher } from "./entities.ts";
import { EntityIndex } from "./multimatch.ts";
import { buildPostings, computeDf, linkTargets, weightDfMap, weightMap } from "./score.ts";
import { allDomains, buildHome, buildMoc, homePath, isForeignMoc, mocPath } from "./moc.ts";
import { checkLinks } from "./verify.ts";

export interface EngineInput {
  settings: Settings;
  /** YYYY-MM-DD（本地日期；注入以保证可复跑） */
  today: string;
  /** vault 内全部文件（相对路径，含非 md） */
  allFiles: readonly string[];
  /** 在范围 md 的文本内容（已按 UTF-8 解码并做通用换行归一） */
  contents: ReadonlyMap<string, string>;
  /** 非 UTF-8 被跳过的 md */
  skippedBinary?: readonly string[];
  /** 被排除的 md 计数 */
  excludedCount?: number;
  /** 当前 _moc/*.md 的内容（这些文件在扫描范围之外，需单独读取） */
  mocContents?: ReadonlyMap<string, string>;
  /**
   * 可选的阶段计时回调：每完成一个阶段调用一次（阶段名, 该阶段毫秒）。
   * 不传则零开销、输出不变（bench / 性能回归门槛用）。
   * 配合同步驱动（planRun）计时才准确：异步驱动 yield 的等待时间会记进当前阶段。
   */
  onPhase?: (name: string, ms: number) => void;
}

export interface EntityUsage {
  term: string;
  source: EntityMatcher["source"];
  /** 出现在多少篇文档里 */
  df: number;
}

export interface RunReport {
  scanned: number;
  excluded: number;
  skippedBinary: number;
  domains: Array<{ id: string; name: string; count: number }>;
  plannedChanges: number;
  mocPlanned: number;
  /** 目标路径被非本插件文件占用、因而**未写入**的 MOC（保护用户自己的同名文件） */
  mocConflicts: string[];
  /** 本插件以前生成、这次不再生成的索引页（文件夹删了或改名了）：移到回收站 */
  mocStale: string[];
  autoLinkTotal: number;
  warnings: string[];
  unmappedFiles: string[];
  brokenManaged: Array<[string, string]>;
  brokenPreexist: Array<[string, string]>;
  entityUsage: EntityUsage[];
  /** 从未命中的词表项（清理用） */
  unusedEntities: string[];
  /** 命中过泛的词（>80% 文档命中，建议加停用词） */
  tooBroadEntities: string[];
}

export interface PlanOutput {
  report: RunReport;
  rels: string[];
  domainById: Map<string, DomainRule>;
  domains: Map<string, string>;
  changedDocs: string[];
  mocChanges: Map<string, { old: string | null; new: string }>;
  /** 要移到回收站的旧索引页 → 计划时的内容（执行前据此确认没被改过） */
  mocRemovals: Map<string, string>;
  /** 待写入：正文变更 + MOC 变更 */
  writes: Map<string, string>;
  /** 写前原文（仅正文） */
  originals: Map<string, string>;
  /** 全部正文的最终内容（含未变更者，供校验用） */
  newContents: Map<string, string>;
  matchers: EntityMatcher[];
  /** 每篇在范围笔记的相关目标（已按 linkTargets 截断 topN）——供只读视图直接查，不重算 */
  autolinks: Map<string, string[]>;
  /** 每篇在范围笔记的标题（显示用，含别名/文件名回退）——供只读视图显示 */
  titles: Map<string, string>;
  /** 每篇在范围笔记的显示名：标题唯一时用标题，标题被多篇共用时用文件名（见 text.ts displayNames） */
  labels: Map<string, string>;
  /** 每篇在范围笔记命中的实体集——供只读视图算「为什么相关」的共享主题 */
  docEntities: Map<string, Set<string>>;
  /** 每篇在范围笔记的摘要（正文第一个可读行）——供只读视图显示 */
  summaries: Map<string, string>;
}

/**
 * 两篇笔记的共享主题 = 实体集交集（按 code point 排序）。无交集返回 []。
 * 供「为什么相关」展示：侧边栏视图与文末托管区块共用。
 */
export function sharedTopics(
  docEntities: ReadonlyMap<string, Set<string>>,
  a: string,
  b: string,
): string[] {
  const mine = docEntities.get(a);
  const theirs = docEntities.get(b);
  if (!mine || !theirs) return [];
  const shared: string[] = [];
  for (const x of mine) if (theirs.has(x)) shared.push(x);
  return pySort(shared);
}

/** 实体数超过它才用 EntityIndex（实测 41 个实体时逐个正则更快，681 个时慢 5 倍） */
const ENTITY_INDEX_MIN = 64;

/** 每处理这么多篇让出一次（异步版本里把主线程还给 Obsidian，界面不冻住） */
const YIELD_EVERY = 200;

/** 同步跑完（CLI、测试用） */
export function planRun(input: EngineInput): PlanOutput {
  const it = planSteps(input);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/**
 * 引擎本体：生成器，在耗时的逐篇循环里 yield（不改变任何计算）。
 * 异步驱动（window.setTimeout，弹窗窗口作用域正确）在 obsidian/runner.ts，
 * Node 侧驱动在 tools/cli 与 tests 各自实现，本文件不碰任何定时器。
 */
/** 阶段计时用高精度时钟（仅传入 onPhase 时调用；Node 与 Obsidian 渲染进程都有 performance） */
function clock(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function* planSteps(input: EngineInput): Generator<void, PlanOutput, void> {
  const s = input.settings;
  // 阶段计时：onPhase 未传时全是空操作，不影响任何计算与输出
  const onPhase = input.onPhase;
  let phaseAt = onPhase ? clock() : 0;
  const lap = (name: string): void => {
    if (!onPhase) return;
    const now = clock();
    onPhase(name, now - phaseAt);
    phaseAt = now;
  };
  // 其他插件的数据文件（Excalidraw、Kanban）不当笔记处理：不写入，也不参与互链
  const pluginFiles = s.scan.skipPluginFiles
    ? [...input.contents].filter(([rel, c]) => isPluginDataFile(rel, c)).map(([rel]) => rel)
    : [];
  const skip = new Set(pluginFiles);
  const rels = pySort([...input.contents.keys()].filter((rel) => !skip.has(rel)));
  const warnings: string[] = [];
  lap("setup");

  // ---- F1 领域归类
  const domains = new Map<string, string>();
  const unmappedFiles: string[] = [];
  for (const rel of rels) {
    const r = classify(rel, s);
    domains.set(rel, r.domainId);
    if (r.unmapped) unmappedFiles.push(rel);
  }
  for (const rel of unmappedFiles) warnings.push(fillTemplate(s.texts.unmappedWarning, { rel }));

  const domainById = new Map<string, DomainRule>();
  for (const d of allDomains(s)) domainById.set(d.id, d);
  lap("classify");

  // ---- 标题 / 摘要
  const titles = new Map<string, string>();
  const summaries = new Map<string, string>();
  for (const rel of rels) {
    const c = input.contents.get(rel) as string;
    titles.set(rel, titleOf(c, rel, s));
    summaries.set(rel, summaryOf(c, s));
  }
  // 显示名：标题只是正文里的小节名时（多篇笔记共用一个 `# xxx`）退回文件名
  const labels = displayNames(titles);
  lap("titles+summaries");

  // ---- F3 实体与互链打分
  const srcDocs = rels.map((rel) =>
    entitySourceDoc(rel, input.contents.get(rel) as string, titles.get(rel) as string),
  );
  const matchers = buildEntityMatchers(s, srcDocs);
  const weights = weightMap(matchers);
  // 实体多时一次扫描匹配全部实体（结果与逐个正则相同，见 multimatch.ts）；
  // 只有几十个时逐个正则更快
  const index = matchers.length > ENTITY_INDEX_MIN ? new EntityIndex(matchers) : null;
  lap("matchers");
  const docEntities = new Map<string, Set<string>>();
  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i];
    const c = input.contents.get(rel) as string;
    docEntities.set(rel, index ? index.hits(entityText(c, s)) : entitiesOf(c, matchers, s));
    if (i % YIELD_EVERY === YIELD_EVERY - 1) yield;
  }
  // E5（结构性）：同一文件夹下的笔记共享该文件夹名实体——不经过文本匹配，直接并入
  // 笔记自己的实体集。下游 df / postings / rankRelated 一行不用改：顶层目录段人人都有，
  // 被 1/df 稀释到接近零；只有几篇笔记的深层子文件夹段权重自动升高。
  // 注意这些实体不在 matchers 里（除非 E5 词义性也开着），因此 entityUsage 报告不含它们。
  if (s.entities.fromPaths) {
    for (const rel of rels) {
      const set = docEntities.get(rel) as Set<string>;
      for (const seg of pathSegmentsOf(rel, s)) set.add(seg);
    }
  }
  lap("entity-match");
  const df = computeDf(docEntities);
  const postings = buildPostings(docEntities);
  // ---- 实体使用情况（清理无效词 / 发现过泛词）。算在打分前：开启 excludeTooBroad 时
  // 过泛实体不参与打分（默认关 → 既有输出不变）
  const entityUsage: EntityUsage[] = matchers.map((m) => ({
    term: m.term,
    source: m.source,
    df: df.get(m.term) ?? 0,
  }));
  const unusedEntities = entityUsage.filter((x) => x.df === 0).map((x) => x.term);
  const broadThreshold = Math.max(1, Math.floor(rels.length * 0.8));
  const tooBroadEntities = entityUsage.filter((x) => x.df >= broadThreshold).map((x) => x.term);
  lap("df+postings");
  // 链接目标缩短：文件名全 vault 唯一就只写文件名，撞了往上补目录段（universe 含排除目录，防抢占）
  const linkShort = shortestTargets(
    rels,
    input.allFiles.filter((f) => f.toLowerCase().endsWith(".md")),
  );
  lap("shortest-targets");
  // 打分权重表 weight/df 一次算完（rankRelated 内层循环只查一次表）
  const wdf = weightDfMap(df, weights);
  const excludeTooBroad = s.related.excludeTooBroad && tooBroadEntities.length > 0
    ? new Set(tooBroadEntities)
    : undefined;
  const autolinks = new Map<string, string[]>();
  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i];
    autolinks.set(rel, linkTargets(rel, rels, docEntities, domains, df, weights, s, postings, wdf, excludeTooBroad));
    if (i % YIELD_EVERY === YIELD_EVERY - 1) yield;
  }
  lap("linkTargets");

  const fileSet = new Set(input.allFiles);

  // ---- 逐篇改写：剥掉旧区块，按需追加「相关笔记」区块
  const transform = (rel: string, c: string): string => {
    if (isOptedOut(c, s)) return c;
    const out = stripAllBlocks(c, s);
    const sep = blockSeparator(out, s);

    if (!s.related.enabled) return out;
    const dom = domainById.get(domains.get(rel) as string) as DomainRule;
    let body = s.texts.relatedHeading + "\n\n";
    // 关掉索引页时不链过去：那一页不会生成，链接会失效
    if (s.moc.enabled) body += fillTemplate(s.texts.relatedNavLine, { link: wikilink(mocPath(dom, s)) }) + "\n";
    const targets = autolinks.get(rel) as string[];
    const displays = collapseDisplays(targets, dedupeDisplays(targets, (t) => labels.get(t) ?? ""), linkShort);
    for (const t of targets) {
      let line = fillTemplate(s.texts.relatedEntryLine, { link: wikilinkT(linkShort.get(t) ?? t.replace(/\.md$/, ""), displays.get(t)) });
      // P0-2：可选显示「为什么相关」——共享主题与摘要。默认关，保持既有区块逐字节不变（幂等基线）。
      if (s.related.showTopics || s.related.showSummary) {
        const meta: string[] = [];
        if (s.related.showTopics) {
          const topics = sharedTopics(docEntities, rel, t);
          if (topics.length > 0) meta.push(s.texts.relatedTopicsLabel + topics.join(s.texts.relatedTopicsSep));
        }
        if (s.related.showSummary) meta.push(summaries.get(t) ?? s.texts.noSummary);
        if (meta.length > 0) line += s.texts.relatedEntryMetaSep + meta.join(s.texts.relatedEntryMetaSep);
      }
      body += line + "\n";
    }
    return appendEndBlock(out, s.related.blockTag, body, sep);
  };

  const newContents = new Map<string, string>();
  const changedDocs: string[] = [];
  let autoLinkTotal = 0;
  for (const rel of rels) {
    const orig = input.contents.get(rel) as string;
    const out = transform(rel, orig);
    newContents.set(rel, out);
    if (out !== orig) changedDocs.push(rel);
    autoLinkTotal += (autolinks.get(rel) as string[]).length;
  }
  lap("transform");

  // ---- F2 MOC
  const domainRels = new Map<string, string[]>();
  for (const d of allDomains(s)) domainRels.set(d.id, []);
  for (const rel of rels) (domainRels.get(domains.get(rel) as string) as string[]).push(rel);

  const domainCounts = new Map<string, number>();
  const mocFiles = new Map<string, string>();
  const mocReport: Array<{ id: string; name: string; count: number }> = [];
  const prevMoc = input.mocContents ?? new Map<string, string>();
  const mocConflicts: string[] = [];
  // 只差大小写的路径在 macOS / Windows 上是同一个文件：Obsidian 按原样查不到它，
  // create 会抛 "File already exists" 并中断整轮写入；在区分大小写的系统上则会多出一个
  // 几乎同名的文件。两种都不要——和“被别人的文件占用”一样跳过并报告。
  const lowerOwner = new Set(input.allFiles.map((f) => f.toLowerCase()));
  const plannedLower = new Set<string>();
  /** 目标路径已被非本插件生成的文件占用 → 不写，只记录（宁可少建索引页，不可覆盖别人的文件） */
  const putMoc = (p: string, content: string): void => {
    const key = p.toLowerCase();
    const caseClash = plannedLower.has(key) || (!fileSet.has(p) && lowerOwner.has(key));
    if (caseClash || isForeignMoc(p, prevMoc, s)) {
      mocConflicts.push(p);
      return;
    }
    plannedLower.add(key);
    mocFiles.set(p, content);
  };
  for (const d of allDomains(s)) {
    const list = domainRels.get(d.id) as string[];
    domainCounts.set(d.id, list.length);
    mocReport.push({ id: d.id, name: d.name, count: list.length });
    if (s.moc.enabled) {
      putMoc(mocPath(d, s), buildMoc(d, list, { titles: labels, summaries, today: input.today, targets: linkShort }, s));
    }
  }
  if (s.moc.enabled) putMoc(homePath(s), buildHome(domainCounts, input.today, s));

  // 以前生成、这次不再生成的索引页：只认本插件生成的（isForeignMoc 判为自己的），别人的文件不碰。
  // 关掉索引页时一个都不删——那是「别再更新」，不是「全删掉」
  const mocStale = s.moc.enabled
    ? pySort([...prevMoc.keys()].filter((p) => !mocFiles.has(p) && !isForeignMoc(p, prevMoc, s)))
    : [];

  const mocChanges = new Map<string, { old: string | null; new: string }>();
  for (const [mp, mc] of mocFiles) {
    const old = prevMoc.get(mp) ?? null;
    if (old === mc) continue;
    // 只有日期不同（frontmatter 的 date、主页的生成日期）不算变更：否则每天第一次运行
    // 都要重写全部索引页，git / 同步里多出一堆无意义的改动
    if (old !== null && sameExceptDate(old, mc, input.today)) continue;
    mocChanges.set(mp, { old, new: mc });
  }
  lap("moc");

  // ---- 链接有效性（F6）
  const contentsAfter = new Map(newContents);
  for (const [k, v] of mocFiles) contentsAfter.set(k, v);
  const { brokenManaged, brokenPreexist } = checkLinks(
    rels,
    [...mocFiles.keys()],
    contentsAfter,
    input.allFiles,
    s,
  );
  lap("checkLinks");

  // ---- 待写入
  const writes = new Map<string, string>();
  const originals = new Map<string, string>();
  for (const rel of changedDocs) {
    writes.set(rel, newContents.get(rel) as string);
    originals.set(rel, input.contents.get(rel) as string);
  }
  for (const [mp, ch] of mocChanges) writes.set(mp, ch.new);

  const report: RunReport = {
    scanned: rels.length,
    excluded: (input.excludedCount ?? 0) + pluginFiles.length,
    skippedBinary: input.skippedBinary?.length ?? 0,
    domains: mocReport,
    plannedChanges: changedDocs.length,
    mocPlanned: mocChanges.size,
    mocConflicts,
    mocStale,
    autoLinkTotal,
    warnings,
    unmappedFiles,
    brokenManaged,
    brokenPreexist,
    entityUsage,
    unusedEntities,
    tooBroadEntities,
  };
  lap("report");

  return {
    report,
    rels,
    domainById,
    domains,
    changedDocs,
    mocChanges,
    mocRemovals: new Map(mocStale.map((p) => [p, prevMoc.get(p) as string])),
    writes,
    originals,
    newContents,
    matchers,
    autolinks,
    titles,
    labels,
    docEntities,
    summaries,
  };
}

/** 便捷：从"全部文件 + 读取器"直接算 plan（CLI 与测试用；Obsidian adapter 自己读） */
export function planFromFiles(
  allFiles: readonly string[],
  readText: (rel: string) => string | null,
  s: Settings,
  today: string,
  mocContents?: ReadonlyMap<string, string>,
): PlanOutput {
  const { inScope, excludedCount } = collectInScope(allFiles, s);
  const contents = new Map<string, string>();
  const skippedBinary: string[] = [];
  for (const rel of inScope) {
    const text = readText(rel);
    if (text === null) skippedBinary.push(rel);
    else contents.set(rel, text);
  }
  return planRun({
    settings: s,
    today,
    allFiles,
    contents,
    skippedBinary,
    excludedCount,
    mocContents,
  });
}

/** 新内容把今天的日期换回旧页面的日期后与旧页面一致 → 只有日期变了 */
function sameExceptDate(old: string, next: string, today: string): boolean {
  const m = /^date: (.+)$/m.exec(old);
  if (!m || m[1] === today) return false;
  return next.split(today).join(m[1]) === old;
}
