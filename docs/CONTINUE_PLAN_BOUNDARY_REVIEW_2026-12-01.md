# 续写章节计划边界核查（2026-12-01）

## 缘起

排查长篇续写是否需要修改 `/continue` 的入口门禁：代码里存在两个看似冲突的机制——入口 `novel.js:3808` 的 `startCh > totalPlannedChapters` 提前暂停，以及循环内 `extendBookPlanAtBoundary`（`novel.js:2520`）的自动扩展。初看像是"门禁早于扩展、导致扩展永远没机会执行"的时序错位，git 历史也显示门禁（2026-08-17，提交 `ac30b673`）比自动扩展（2026-11-17，提交 `3242039`）早三个月引入。

## 核查结论：常规路径不存在该错位

`/continue` 在入口门禁之前，已经先调用 `ensureExecutableChapterPlan(novel, targetWordCount)`（`novel.js:3590`）。该函数按"剩余字数 ÷ 实际平均章长"把章节计划补齐到 `desiredPlanEnd = max(planEnd, highestCompleted + remainingChapterCount)`（`novel.js:2407-2447`），并通过 SSE 发出"系统已自动扩展至第 N 章"状态。

因此到达入口门禁时，`planData` 通常已被补齐，`startCh > totalPlannedChapters` 不成立。入口门禁实际是**防御性断言**，不是常规执行路径。用户实际操作中也未复现过该暂停。

曾尝试在入口门禁前补一次 `extendBookPlanAtBoundary`，核查后确认为无效改动并已回滚：正常路径是死代码；固定章数或无大纲的异常路径又会被 `extendBookPlanAtBoundary` 自身的守卫（`getFixedChapterCount`、`!novel.outline`）拒绝。

## 计划边界的三层保障

| 层次 | 位置 | 作用 | 边界 |
|---|---|---|---|
| 续写入口补齐 | `ensureExecutableChapterPlan`，`novel.js:2383`、调用点 `:3590` | 按剩余字数与实际平均章长把计划补到目标章号，覆盖绝大多数长篇场景 | 无大纲时无法生成计划；固定章数按锁定章数约束 |
| 循环内边界扩展 | `extendBookPlanAtBoundary`，`novel.js:2520`，调用点 `:3387`、`:3878` | 每章提交后检查，模型持续少写时按实际章长再补 | `extensions >= 3` 硬上限；只在末章边界触发；固定章数/无大纲/已达标时不扩展 |
| 入口门禁 | `novel.js:3808` | 前两层都未能提供下一章计划卡时，明确暂停并提示 `plan_needs_extension` | 固定章数写完、无大纲等情况属于预期暂停 |

## 真正需要警惕的边界

1. **扩展次数上限 3 次**：若模型持续把实际章长写得远低于 `chapterWordTarget`，入口补齐按平均章长估算的章数会在循环中被逐批耗尽，3 次扩展用完后进入 `plan_needs_extension` 暂停。这是行为边界，不是 bug；要支持更长作品，应调整 `extensions` 上限或章长估算策略，而不是改入口门禁。
2. **固定章数作品不自动扩展**：`targetChapterCount` 一旦锁定，`getFixedChapterCount` 会让两层扩展都拒绝，写完即进入完成判定或暂停。这是用户显式约束，符合设计。
3. **无大纲不合成计划**：`extendBookPlanAtBoundary` 明确要求 `novel.outline` 非空，避免凭空生成剧情；这种情况需要用户补充大纲。

## 本次未做的改动

- 未修改入口门禁或 `extendBookPlanAtBoundary`。
- 已回滚核查期间加入的入口扩展分支。`server/routes/novel.js` 本次唯一保留的改动是此前 P1 的语义记忆批量落盘。
- 集成测试 `node --test tests/novelGeneration.integration.test.js` 90 项通过。

## 教训

从 git 提交时间推断"时序错位"不足以证明运行时缺陷。判断跨请求/跨循环的控制流问题，必须先确认更早的调用链是否已经完成了状态补齐，再决定是否修改门禁。
