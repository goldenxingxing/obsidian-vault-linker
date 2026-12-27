# TODO — 优化计划

> 来源：2026-12-26 全仓库代码审阅（`src/core` 纯引擎 + `src/obsidian` 适配层，约 8.8k 行）。
>
> **通用约束（每一项都适用）**
> - `npm run check`（typecheck + lint + test + check:release）全绿；改核心前后各跑一次。
> - **幂等基线不可破坏**：不打开新默认值时，同一 vault 的输出必须与现状逐字节一致。
> - **确定性不可破坏**：共享实体按 code point 排序后求和、得分量化 12 位（见 `score.ts` 文件头）。
> - `src/core` 保持纯函数、零 Obsidian 依赖；新逻辑优先放 core，便于 `node --test` 覆盖。
> - 明确不做：语义 embedding、往正文写内联链接、任何网络访问（见 README「Limits」）。

---

## P0 — 性能（按实施顺序，前一项是后一项的量尺）

### P0-1 每篇文档只做一次预处理（Derived 结构）

**现状**：同一篇正文在一轮 plan 里被反复全文扫描——
`titleOf`、`summaryOf`、`entityText` 各自执行 `bodyWithoutFm(stripAllBlocks(content))`；
`entitySourceDoc` 对 frontmatter 做两次 `parseFrontmatterTags`；`transform` 又 `stripAllBlocks` 一次；
`checkLinks` 再全文扫一遍。`stripEndBlock` 是带 lazy `[\s\S]*?` 的全局替换，成本不低。

**目标**：`planSteps` 入口对每篇算一次 `Derived`，下游全部改为读字段；输出逐字节不变。

**实现要点**：
- `interface Derived { stripped: string; body: string; fm: string | null; tags: string[];
  aliases: string[]; title: string; summary: string }`（`stripped` 已剥托管区块，`body` 再剥 frontmatter）。
- `titleOf` / `summaryOf` / `entityText` 增加接受已预处理文本的重载（或拆 `titleOfBody` 等纯函数，
  原函数留作薄包装，测试与 CLI 调用处不动）。
- 放在 `src/core/engine.ts` 内或新模块 `derive.ts`；保持 `planSteps` 的 yield 节奏。
- 全部现有测试 + `tools/bench.ts` 对照：输出一致、耗时下降。

**验收**：`npm run check` 全绿；bench 中「预处理」阶段耗时下降且总耗时 ≤ 基线；
`planRun` 输出与改前逐字节相同（可用现有 fixture 直接 diff）。

---

### P0-2 增量 plan：每文件派生缓存

**现状**：`runner.ts:buildEngineInput` 每轮读全库；`planVault` 每轮对每篇重跑标题/摘要/实体匹配。
自动更新（静置到期）时改 1 篇也全库重算。

**目标**：未变更文件的派生结果（标题、摘要、tags/aliases、实体集）直接复用，跳过 regex 扫描；
一轮成本向「变更文件数」收敛。

**实现要点**：
- 引擎保持纯函数：`EngineInput` 加可选 `cache?: ReadonlyMap<string, DocCacheEntry>`，
  `PlanOutput` 带出更新后的 `cache`；不传则与现状完全一致。
- `DocCacheEntry = { hash: string; title: string; summary: string; tags: string[];
  aliases: string[]; entities: string[] }`。
  **不缓存全文**（磁盘膨胀）；正文仍要读（写回比较需要），读盘改并发（见 P0-3）。
- 失效判据：`hash = sha256(content)`（简单可靠；若 bench 证明读盘+哈希本身是瓶颈，再退到
  mtime+size 快判 + 命中后再哈希校验）。另外缓存整表记一个「词表/设置签名」（matchers + 影响
  派生字段的 settings 字段），签名不匹配整表作废。
- 缓存落盘：`<configDir>/plugins/<id>/plan-cache.json`（与 `queue.json` 同级；损坏/缺失直接重建）。
- **等价性**：单测断言「带缓存 plan === 无缓存 plan」（含改设置、改文件、删文件、改别名等场景）。
- 先看 `tools/bench.ts` 的分阶段结果（基线在 README「Performance」）：若实体匹配占比小、读盘占比大，则本项重心放在并发读与会话内全文缓存
  （key=mtime+size，只放内存）。

**验收**：`npm run check` 全绿；等价性 golden 测试通过；合成 vault 上「只改 1 篇」的一轮
plan 耗时显著低于全量首轮（bench 里给出对比数字）。

---

### P0-3 PlanService：同一份 plan 只算一遍（含 related-view 校准缺口修复）

**现状**：
- `main.ts:run()`、`main.ts:reconcileOnStartup()`、`related-view.ts:recompute()` 各自调用
  `effectiveSettings + planVault`，互不共享；侧边栏开着时每次 vault 改动（防抖 2 s）整库重算，
  与 watcher 的自动 run 并行抢主线程。
- **缺口**：`related-view.ts` 文件头注释写「打开时先用 lastPlan 秒开，再在后台重算一次校准」，
  但 `onOpen()` 只有 `if (!this.plan) await this.recompute()`——有 lastPlan 时从不校准。改完设置
  （如 topN）后，面板停在旧结果直到 vault 再变。
- `buildEngineInput` 对每个文件串行 `await readBinary`（6k 篇 = 6k 次往返）。
- `buildDiscoverDocs`（wizard）又独立读一遍全库。

**目标**：一个入口持有「当前 plan」：single-flight、按需重算、不知道旧结果。

**实现要点**：
- `main.ts` 内聚一个 PlanService（或 `obsidian/plan-service.ts`）：`getPlan({force})`、
  代次号、进行中去重；`run()` / `reconcileOnStartup()` / `related-view` / wizard 读取文档集都走它。
- `related-view.onOpen()` 在 `plan` 存在时也安排一次后台校准（或订阅 PlanService 的更新事件）。
- `buildEngineInput` 的读盘改为并发限流（如 16 并发），保持结果顺序无关（`contents` 是 Map）。
- wizard 的文档集复用同一份内容快照，不重复读盘。

**验收**：run 与侧边栏不再各算一份（bench/日志可验证只跑一次）；改设置后打开侧边栏点
「预览」或等一次校准，结果与设置一致；`npm run check` 全绿。

---

## P1 — 正确性修复 + 已承诺功能

### P1-1 watcher 待更新队列在 busy/异常时被无声吞掉

**现状**（`src/obsidian/watch.ts` `fire()`）：先 `this.dirty.clear()` 再 `await onQuietReached(...)`；
而 `main.ts:run()` 在 `this.busy` 时直接 `return []`，异常时 catch 也是 `return []`。此时
`selfWritten` 为空、`baseline` 已推到 `after` 快照——这批到点的笔记既不在 dirty，也不会被再次
检出，**永久丢失待更新**，直到文件下次再改。
典型触发：静置期满自动 run 的瞬间用户点了「预览」（dry-run 不写文件，但 `run()` 结束会
`markApplied(undefined)` 清空队列）。

**目标**：未真正处理（busy / 抛错）时，待更新不丢。

**实现要点**：
- `onQuietReached` 返回值区分「已处理（写了哪些路径）」与「未处理（请保留队列）」——例如返回
  `{written, handled: boolean}` 或未处理时返回 `null`；`fire()` 在未处理时把 `originals`
  合并回 `dirty`，不把 `baseline` 推到 `after`（或推到 `before`）。
- `run()` busy 分支返回「未处理」而不是 `[]`（其现有调用方 `openRelatedView` 等不受影响）。
- 单测（`tests/adapter.test.ts` 或新 `watch` 单测）：模拟 run 期间 busy/抛错，断言 dirty 保留。

**验收**：上述失败场景测试通过；正常路径行为不变。

---

### P1-2 `verify.ts:linkOk` 对排除目录里的笔记误报

**现状**：`basenameSet` 只由 `rels`（在范围）+ `mocKeys` 构造，而 `fileSet` 来自 `allFiles`
（含排除目录）。指向排除目录中已有笔记的 `[[Note]]`（无路径）会被报成 `brokenPreexist`。
只影响报告噪声，不影响写入。

**实现要点**：用 `allFiles` 里 `.md` 的 basename 一起建 `basenameSet`（保持跳过非 md）。

**验收**：补一条单测；现有报告输出对不含此类链接的 vault 不变。

---

### P1-3 排序 / 过滤 + 面板内搜索

**现状**：相关列表只按引擎得分降序排；无按时间/名称排序，无搜索、无过滤。

**目标**（侧边栏视图内，纯 UI，不动文件区块）：
1. 排序：按得分 / 修改时间 / 创建时间 / 名称；
2. 面板内搜索框：匹配词或 `#tag`，可选 any/all，前缀 `-` 排除；
3. 过滤：最少共享主题数（如 ≥2）。

**实现要点**：
- 视图内做，不改 `engine.ts` 的 `linkTargets`（保持文件区块幂等）；
- 排序所需的 mtime/ctime 从 `app.vault.getAbstractFileByPath(rel).stat` 取（Obsidian 已带）；
- 搜索匹配标题 + 正文首行（摘要已有）；`#tag` 匹配用 `parseFrontmatterTags`（core/frontmatter.ts）；
- 过滤最少共享主题用 `PlanOutput.docEntities`（引擎已暴露）。
- 新增：把排序/搜索/过滤逻辑抽成 `src/core/` 纯函数（如 `related-filter.ts`），用 `node --test`
  覆盖（`obsidian` 运行时依赖的 UI 层测不了，这是仓库现有分层约定）。

**验收**：视图能按时间/名称切换排序；搜索词/`#tag` 实时过滤；`-draft` 排除草稿。

---

## P2 — 微优化 / 内存 / 产品 / 工程

### P2-1 `pycompat` 快路径 + `summaryOf` 流式取行
- `pyCompare` / `pySort` / `pyLen` 在无代理对（绝大多数 ASCII 路径与词条）时走 `charCodeAt`
  快路径，检出代理对才退回 iterator 慢路径（Python code-point 序与 UTF-16 序在 BMP 一致）。
- `summaryOf` 的 `pySplitLines(body)` 会把整篇切成行数组，只为取第一行可读行 → 改为逐行游标
  （与 `pySplitLines` 同语义的迭代器），避免大文档整篇分配。
- 验收：pycompat 单测（含 astral 字符）全绿；bench 中相关阶段下降。

### P2-2 `planSteps` 的 yield 补齐
- 现状只在实体匹配与 `linkTargets` 循环里每 200 篇 yield；标题/摘要循环、`transform` 写回循环、
  `checkLinks`、`buildMoc` 都没有 yield，大库会连续占主线程数秒。
- 统一在每个逐篇阶段 yield（成本为零，不改变输出）。
- 验收：`npm run check`；大库合成场景下主线程最长阻塞段下降（bench 可打印每阶段最长时间）。

### P2-3 `lastPlan` 轻量化（内存）
- `PlanOutput` 含 `newContents`（全部正文）+ `originals` + `writes`，`main.ts` 的 `lastPlan`
  一直留到下一轮；侧边栏实际只用 `autolinks / titles / labels / docEntities / summaries`。
- apply 完成后释放重型字段，或另存一个 `ViewSnapshot`；`formatReport` 只需要 `report`。
- 验收：功能不变；大库内存峰值下降（可用 bench 的 process.memoryUsage 粗测）。

### P2-4 `EntityIndex` 复用
- `new EntityIndex(matchers)` 每轮重建（含 65536 的 root 表），matchers 签名不变时可缓存复用。
- 依赖 P0-2 的设置签名；收益小，顺手做。

### P2-5 打分模型可选增强（默认参数不变）
- 长度归一：`score / sqrt(|A|·|B|)` 或限制每篇参与打分的实体数，降「长笔记与半个库相关」。
- recency 权重（`stat.mtime`）、标题/别名命中加成、同子文件夹加成。
- 每条都必须是可选开关且默认保持现状输出，另附 fixture 验证开关效果。

### P2-6 反向相关 + 未链接提及面板（只读，不改正文）
- 侧边栏加「哪些笔记把我列为相关」（`plan.autolinks` 天然可反查）。
- 「哪些笔记正文提到了我的标题/别名但没链接我」→ 只读建议列表（用现成 matcher / 文本扫描）。

### P2-7 词表治理 UX
- `terms-modal.ts` / `wizard-modal.ts` 接入上次 report 的 `entityUsage`、`unusedEntities`、
  `tooBroadEntities`：命中 0 次的词一键删除、过泛词一键加停用词。
- `discover` 候选标出已采纳项 / 与现有词表去重。

### P2-8 CI：push/PR 也跑检查 + 性能门槛
- 现状 `.github/workflows/release.yml` 只在 tag 触发，push/PR 没有 `npm run check`。
- 加 push/PR workflow 跑 `npm run check`；再根据 README「Performance」里的 bench 基线给 bench 设上限（可先只报警不拦）。
- 验收：PR 上能看到 typecheck/lint/test 结果。

---

## 建议实施顺序

1. **P0-2**（派生缓存；顺手把 P0-1 的 Derived 一次预处理作为它的底座一起做）→ **P0-3**（PlanService）（P0-1 单独做收益小、可后置）
2. 穿插 **P1-1**（丢队列，小改动高价值）、**P1-2**
3. **P1-3**（排序 / 搜索 / 过滤，独立）
4. P2 按需捡：P2-1/2/3/8 稳赚小修，P2-5/6/7 属新功能

