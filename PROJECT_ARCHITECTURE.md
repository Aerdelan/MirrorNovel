# MirrorNovel 项目逻辑关系文档

> 本文档以当前代码为准，描述当前仍在维护的模块、数据流和接口。接口清单按路由源码整理，具体请求体与行为以路由实现为准；历史修复背景见 `docs/` 下对应记录。

## 一、项目全景

MirrorNovel 是一个 AI 小说创作平台，提供小说生成、轻小说生成、导入续写、书架管理、文本润色、编辑引擎、写作人格、个人参考库、写作偏好体系、连续短剧工作台和模型线路配置。

### 工程与技术栈

| 工程 | 技术 | 当前职责 |
|---|---|---|
| 用户端 Web `client/` | Vue 3 + Pinia + Vue Router + Vite | 生成、续写、润色、书架、参考库、剧本、写作样稿、个人资料和登录 |
| 管理端 Web `admin/` | Vue 3 + Vue Router + Vite | 数据概览、用户管理、Token 用量（文本模型与生图线路一律由用户自备） |
| 桌面端 `desktop/` | Electron + Vue 3 | 三栏工作台、本地静态服务与 API 代理、本机多线路配置；通过 Vite alias 复用 `client/src` |
| App 端 `app/` | uni-app Vue 3 + Capacitor | 移动端生成、续写、润色、书架和个人资料，独立实现；「我的」页直接填自备接口地址 / 密钥 / 各任务模型，与网页端共用 `PUT /api/auth/model-config` 的 `provider: 'cloud'` 契约 |
| 服务端 `server/` | Node.js + Express | REST API、SSE 流式生成、鉴权、分布式租约与任务调度 |
| 公共模块 `shared/` | ESM | 验证码重试间隔与蓝图文本兼容处理，被 client / app / server 引用 |
| 数据库 | MongoDB + Mongoose | 用户、作品、任务租约、参考库、剧本、写作偏好等 14 个集合 |
| AI 引擎 | OpenAI-compatible HTTP API / Ollama | 大纲、正文、续写、推理审稿、润色、编辑、蒸馏与剧本任务 |
| 外部采集 | Playwright + HTTP + 字体映射工具 | 番茄内容导入与字体解码辅助 |
| 官网 `website/` | 零依赖 Node 脚本 | 桌面端静态官网生成、SEO 与 Release 同步 |
| 宣传片 `promo-video/` | Node + ffmpeg | 桌面截图录制与宣传片合成，非运行时依赖 |

### 端代码复用关系

- `desktop/vite.config.js` 将 `@client` / `@client-src` 指向 `client/src`，桌面渲染层直接编译 Web 端的 views、stores、composables、API 封装、locales 和样式。桌面端只维护外壳（`DesktopShell`、`WorkbenchLayout`）、导航配置、`NovelWorkbench.vue`、`ModelRoutesPage.vue` 与样式覆盖层。`resolve.dedupe` 固定 vue / vue-router / pinia / axios 等依赖，避免打包后出现两份 Pinia。
- Web 与桌面共用 `client/src/router/routes.js`（纯路由数据）和 `client/src/router/createAppRouter.js`（守卫）；Web 使用 `createWebHistory()`，桌面使用 `createWebHashHistory()`。
- `shared/` 仅两个模块：`authRetry.mjs`（认证重试等待时间）与 `blueprintPlan.mjs`（旧 `planText` 蓝图兼容）。
- App 端不复用 Web 页面，只通过 `shared/authRetry.mjs` 与服务端接口保持一致；其 SSE 实现为简化版 XHR。

## 二、模块依赖关系

```text
用户端 Web / 桌面端 / App 端 / 管理端
        │  Axios / uni.request / fetch / SSE（桌面经本地代理转发）
        ▼
server/index.js  ── 11 个路由组
        ├── /api/auth               routes/auth.js               ── User / VerificationCode
        ├── /api/novel              routes/novel.js              ── Novel / GenerationJob / ChapterVersion
        ├── /api/persona            routes/persona.js            ── WritingPersona
        ├── /api/reference          routes/reference.js + referenceFanqie.js ── ReferenceNovel
        ├── /api/screenplay         routes/screenplay.js         ── Screenplay / GenerationTask
        ├── /api/writing-samples    routes/writingSamples.js     ── WritingSample
        ├── /api/writing-feedback   routes/writingFeedback.js    ── WritingFeedback
        ├── /api/writing-preferences routes/writingPreferences.js ── WritingPreference
        ├── /api/style-revisions    routes/styleRevisions.js     ── WritingStyleRevision
        ├── /api/admin              routes/admin.js              ── User / SysConfig
        └── /api/health             邮件与 API 健康状态
                │
                ├── services/aiService.js / novelContext.js / storyState.js
                ├── services/semanticMemory.js / chapterToolchain.js / editorialEngine.js
                ├── services/generationJob.js / generationTaskService.js / creativeLease.js
                ├── services/blueprintGeneration.js / longFormPlanning.js / writingAgent.js
                └── services/fanqieScraper.js / playwrightProxy.js / webSearchService.js
                                │
                                ▼
                         MongoDB
```

### 当前前端路由（Web 与桌面共用同一份路由表）

| 路径 | 页面 | 说明 |
|---|---|---|
| `/generate` | GeneratePage | 普通小说和轻小说生成 |
| `/continue` | ContinuePage | 导入文本或已有作品续写 |
| `/bookshelf` | BookshelfPage | 作品列表、暂停、继续、导出 |
| `/novel/:id` | NovelDetailPage | 章节查看、编辑、历史恢复、蓝图和编辑任务；桌面端替换为 `NovelWorkbench` 三栏视图 |
| `/polish` | PolishPage | 文本润色和去 AI 化 |
| `/reference-upload`、`/reference-list` | ReferencePage | 参考上传、蒸馏、结构分析与风格库 |
| `/screenplay` | ScreenplayPage | 剧本项目、分集、批量生成与生图 |
| `/writing-samples` | WritingSamplesPage | 已认可写作样稿库 |
| `/profile` | ProfilePage | 用户资料、写作偏好与模型线路配置 |
| `/login`、`/register`、`/forgot-password` | 登录 / 注册 / 找回密码 | 账号入口 |
| `/models` | ModelRoutesPage | 仅桌面端：本机多线路配置 |

管理端独立路由：`/login`、`/dashboard`、`/users`、`/models`、`/usage`，后四项均由 `AdminPage.vue` 按路径切换标签页。App 端为 9 个页面：生成、续写、书架、详情、润色、我的、登录、注册、找回密码。

## 三、功能模块

### 3.1 用户认证与模型配置

`server/routes/auth.js` 负责注册、登录、JWT 鉴权、个人资料、模型配置、邀请信息、公告和 Ollama 模型探测。密码由 `bcryptjs` 加密，验证码使用 `VerificationCode` 并带 TTL 过期索引。`server/middleware/authRateLimits.js` 对验证码与登录接口做速率限制。

模型配置以用户自备为准（托管 SaaS 线路已暂停，管理端不再代用户配置文本模型）：

1. **用户级自备模型**：保存在 `User.modelConfig`，任务角色为 `outline`、`writing`、`reasoning`、`polish`。网页端「我的 → 模型配置」写账号配置，移动端 `app/src/pages/profile/profile.vue` 写同一份（只有自备云线路，不再有平台线路 picker），桌面端也可以把本机默认线路同步进账号。
2. **账号自备生图线路**：同一份 `User.modelConfig` 里的 `imageBaseUrl` / `imageModel` / `imageApiKey`，与文本 provider 无关（文本走本地 Ollama、生图走自己买的接口是合法组合）。`server/config/imageGeneration.js` 的 `accountImageConfig()` 把它整理成至多一条可用线路，`applyImageInput()` 负责部分更新、密钥封存与「清空即删密钥」。接口地址与文本线路同域名时可复用文本密钥，跨域名绝不自动带过去。
3. **服务端默认线路**：`server/config/modelCatalog.js` 仅由环境变量与历史 `SysConfig(model_catalog)` 提供，作为老账号（`provider: 'system'`）和内部调用的兜底；没有管理端配置入口，`/api/admin/models` 已移除。
4. **桌面端本机线路**：`desktop/src/views/ModelRoutesPage.vue` 与 `composables/useModelConfig.js` 管理多条本机线路，经 `x-mn-model-config` 请求头传给服务端，不写入数据库。生图线路存进账号，因此桌面端用单独的 `PUT /auth/image-config` 保存，避免整份 `PUT /model-config` 覆盖时顺手把文本 provider 改成 `cloud`。

密钥使用 `secretBox.js` 加密保存，公开接口只返回配置状态或尾部提示。`/auth/model-config/verify` 用于保存前测试连接。

### 3.2 小说生成

`server/routes/novel.js` 与 `server/services/aiService.js` 是核心链路，支持：

- 普通小说与轻小说类型；类型真源为 `server/config/novelTypeSku.js`、`novelTypeData.js`、`genreContracts.js` 与 `novelTemplates.js`。
- 单章或整本生成、大纲生成与用户确认。
- 初始故事蓝图生成、编辑、复核与提案决定。
- 章节计划、伏笔、角色状态、情绪曲线和故事完成度评估。
- SSE 流式正文、思考状态、章节状态、Token 用量与完成事件。
- 可选专家模式：正文完成后由 `writingAgent.js` 执行计划、审稿和修订。
- 联网取材：由 `webSearchService.js` 支持 Tavily / Serper / Brave，默认 `WEB_SEARCH_PROVIDER=none`，用户提供的链接仍可触发抓取。

### 3.3 写作人格

`WritingPersona` 保存作者声线、语气节奏、规则、词汇、六轴参数和适用题材。系统预设、用户手动模板、AI 生成模板和从已蒸馏参考提炼的模板都通过 `routes/persona.js` 管理。生成小说时保存 `writingPersonaSnapshot`，避免后续修改模板导致旧作品风格漂移。

### 3.4 续写与故事上下文

续写由 `/api/novel/continue/:novelId`、`/continue-import` 和指定章节接口提供。`novelContext.js` 持久化章节摘要、伏笔文档、事实、未决问题和阶段检查点；`storyState.js` 负责章节计划、创作状态、连续性检查、标签承诺审计和故事蓝图。

记忆使用两层语义结构，由 `semanticMemory.js` 管理：每章根据完整已写正文生成带原文证据的 `chapters[].memorySummary`；默认每六章将上一版阶段记忆与新增章节总结合并为 `contextMemory` v2。完整事实、未决问题及来源保存在账本中，生成时注入阶段记忆、尚未并入阶段的章节总结与相关事实。旧作品首次续写时逐章补齐，正文哈希和章节号用于缓存与修订失效。模型失败保留已写正文和上一版记忆；整本生成暂停等待恢复，单次追加已成功提交时保留成功结果，下一次写作前补齐记忆。详见 `docs/SEMANTIC_MEMORY_2026-10-27.md`。

### 3.5 润色与编辑管线

`novel.js` 提供文本润色、去 AI 化、章节关键字、后台调优和编辑引擎任务。`chapterToolchain.js` 实现本地去 AI 化、质量评分与文本处理；`editorialEngine.js` 按人格、结构、风格一致性和语言修订等阶段处理章节，并通过任务状态接口查询进度。结果可以保存回指定章节或导出文本。

### 3.6 参考库与风格蒸馏

`routes/reference.js` 与 `services/` 下的解析器支持 TXT / Markdown / EPUB / ZIP 导入，按账号隔离。后台分析产出风格档案与结构分析；结构分析结果可编辑、确认应用后才带入创作。`persona.js` 的 `/from-reference/:refId` 把已蒸馏档案转为个人写作人格。番茄预览、下载与导入由 `referenceFanqie.js` 提供，属于管理员受限功能。详见 `docs/creative-feature-migration-20261014.md`。

### 3.7 写作样稿、反馈与偏好（A1 / A2 / A3）

- **A1 写作样稿** `WritingSample`：作者明确认可的短文本，经 `approve` 后进入候选池。
- **A2 风格版本** `WritingStyleRevision`：不可变版本，固化人格快照、样稿和输入预算（最多三段 × 240 字）；作品采用时复制到 `novel.styleRevisionSnapshot`，生成链路只读作品快照。
- **A3 写作反馈与偏好** `WritingFeedback` / `WritingPreference`：人工修改可记为证据，经作者显式确认后提炼为长期偏好；仅 `active` 状态且适用范围匹配的偏好生效。

规划与验收标准见 `docs/WRITING_STYLE_ROADMAP.md`。

### 3.8 连续短剧工作台

`routes/screenplay.js`（第二大路由模块）管理剧本项目、剧本圣经、分集大纲、分场创作、批量生成与修复、场景编辑、生图资产和 TXT / Markdown / HTML / DOCX 导出。「视频生成」是剧本文本的交付方向，不调用视频模型生成完整视频。批量任务由 `generationTaskService.js` 管理，创作操作由 `creativeLease.js` 提供租约与忙状态保护。

### 3.9 番茄导入辅助

`fanqieScraper.js`、`fanqieAuth.js`、`playwrightProxy.js`、`fontDecoder.js` 和字体映射脚本用于获取公开内容、下载章节及处理字体映射。该能力属于导入续写辅助，不是独立的参考库或风格提取系统。

### 3.10 管理端

管理端当前提供：

- 数据概览：用户数、小说数、完成数、进行中数量。
- 用户搜索、禁用和启用。
- Token 用量归因报表。

创作相关参数不再进管理端：文本模型与生图线路由用户自备（见 3.1），剧本输出预算直接沿用 `config/screenplayGeneration.js` 的默认常量。`/api/admin/screenplay-generation` 与 `/api/admin/image-generation` 已移除。

### 3.11 桌面端特有行为

`desktop/electron/main.cjs` 在固定端口 39741–39745 启动本地静态服务以保持浏览器源稳定，并将 `/api` 代理到 `MN_API_TARGET`（可用 `MN_SERVER` 在开发模式覆盖）。代理关闭缓冲并禁用超时以透传 SSE，响应中断时直接销毁连接，避免截断的正文被误判为完成。窗口尺寸与布局偏好持久化；系统保存对话框通过 `preload.cjs` 暴露的 `window.mnDesktop` 提供。安装器需处理托盘常驻导致的进程占用，详见 `docs/WINDOWS_INSTALLER.md`。

## 四、关键数据流与任务机制

### 4.1 新建小说

```text
GeneratePage
  → GET /novel/types/sku（及 /types/full）
  → POST /novel/match-templates（可选）
  → POST /novel/generate-outline（可选）
  → POST /novel/generate-blueprint（整本模式）
  → POST /novel/generate（XHR + SSE）
  → SSE: novel_created / generation_job / outline / chapter_start / content /
         token_usage / expert_revision / chapter_end / completed
  → Novel.chapters + story state 持久化
```

初始蓝图默认向模型请求带篇章、章号标题的中文剧情段落，不启用 JSON 输出模式。服务端按标题整理为内部蓝图对象，保留 `planText` 原文供预览编辑、存储、章节计划和正文约束使用；文本蓝图校验章节覆盖及实际剧情内容。旧 JSON 蓝图仍兼容，`shared/blueprintPlan.mjs` 负责兼容处理。

服务端解析类型、匹配类型模板、注入写作人格与风格快照、生成章节计划，并使用 `processChapter`、`novelContext` 和 `storyState` 更新作品状态。

### 4.2 续写已有小说

```text
BookshelfPage / ContinuePage
  → GET /novel/bookshelf 或 GET /novel/:id
  → POST /novel/continue/:novelId
  → buildAugmentedContext / selectRelevantHistory / ensureSemanticMemory
  → streamGenerate
  → 连续性检查、摘要、伏笔和章节保存
```

导入续写使用 `buildImportContinuePrompt`，保留导入文本的剧情与人物上下文。

### 4.3 生成任务租约、断点与恢复

```text
POST /novel/generate 或 /continue/:novelId
  → reserveGenerationRun（进程内占位，防双击）
  → attachGenerationJob（数据库租约 30s、心跳 10s、fencingToken）
  → createDraftCheckpointer（每 512 字符或 1.5s 落盘）
  → SSE 流式写入 + 语义记忆更新
  → finalizeGenerationJob / releaseGenerationJob
```

`GenerationJob` 的稀疏唯一索引是跨进程互斥锁，服务启动时会等待索引就绪后才接流量。暂停请求写入 `pause_requested` 后由心跳检测到并 `abort()` 当前生成；中章草稿保留在 `GenerationJob.draft`，下次续写从同一 job 与 fencing 序列恢复。启动时 `recoverExpiredJobs()` 释放过期租约但保留草稿，只把无有效租约的 `generating` 作品改为 `paused`。事件可通过 `/generation-job/:novelId/events` 回放。主要实现在 `services/generationJob.js` 与 `routes/novel.js`。

剧本任务走独立的 `GenerationTask` 表：`beginTask` / `claimTask` / `heartbeatTask` / `completeTask` / `requestCancellation`，重启后 `recoverInterruptedTasks()` 保留 checkpoint 并置为暂停或中断。

### 4.4 密码找回

```text
ForgotPasswordPage
  → POST /auth/send-reset-code
  → VerificationCode(type=reset, 10分钟有效)
  → POST /auth/reset-password
  → bcrypt 加密新密码并删除已使用验证码
```

## 五、API 路由表

> 鉴权列标注“是”表示需要 `auth` 中间件；未标注的路由为公开或由管理端中间件保护。

### 认证 `/api/auth`

| 方法 | 路径 | 用途 | 鉴权 |
|---|---|---|---|
| POST | `/send-code` | 注册验证码 | 否 |
| POST | `/send-reset-code` | 密码重置验证码 | 否 |
| POST | `/reset-password` | 使用验证码重置密码 | 否 |
| POST | `/register` | 注册 | 否 |
| POST | `/login` | 登录 | 否 |
| GET / PUT | `/profile` | 当前用户资料 | 是 |
| GET / PUT | `/model-config` | 获取 / 保存模型配置（含账号生图线路） | 是 |
| PUT | `/image-config` | 只更新账号生图线路，不动文本 provider | 是 |
| POST | `/model-config/verify` | 测试模型线路连接 | 是 |
| GET | `/stats` | 用户写作统计 | 是 |
| GET | `/invite-info` | 邀请信息 | 是 |
| GET | `/announcement` | 公告状态 | 是 |
| POST | `/dismiss-announcement` | 关闭公告 | 是 |
| GET / POST | `/ollama/models` | Ollama 模型探测 | 是 |

### 小说 `/api/novel`

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/types`、`/types/full`、`/types/sku`、`/types/map` | 小说类型数据 |
| POST | `/match-templates` | 匹配类型模板 |
| POST | `/generate-outline` | 生成大纲（SSE） |
| POST | `/generate-blueprint` | 生成初始故事蓝图（SSE） |
| POST | `/generate` | 创建并流式生成小说（SSE） |
| POST | `/continue/:novelId` | 继续生成（SSE，也用于指定章节续写） |
| POST | `/continue-import` | 导入文本续写（SSE） |
| GET | `/bookshelf` | 用户书架 |
| GET | `/:novelId` | 小说详情 |
| DELETE | `/:novelId` | 删除小说 |
| POST | `/pause/:novelId` | 请求暂停生成 |
| PUT | `/:novelId/outline` | 更新大纲 |
| PUT / DELETE | `/:novelId/chapter/:chapterNumber` | 编辑 / 删除章节 |
| POST | `/:novelId/continue-chapter/:chapterNumber` | 指定章节续写 |
| GET / POST | `/export` | 导出 TXT 或 ZIP |
| GET | `/:novelId/blueprint` | 蓝图设置 |
| PUT | `/:novelId/blueprint/settings` | 更新蓝图设置 |
| POST | `/:novelId/blueprint/review` | 蓝图复核 |
| POST | `/:novelId/blueprint/proposals/:proposalId/decision` | 提案决定 |
| POST | `/:novelId/plan-drift-review` | 计划偏离复核 |
| POST | `/:novelId/analyze-structure` | 结构分析（复用参考模块） |
| GET | `/:novelId/chapter/:chapterNumber/versions` | 章节历史列表 |
| POST | `/:novelId/chapter/:chapterNumber/versions/:version/restore` | 恢复历史版本 |
| PUT | `/:novelId/style-revision` | 采用写作风格版本 |
| GET | `/generation-job/:novelId` | 生成任务状态 |
| GET | `/generation-job/:novelId/events` | 生成事件回放 |
| GET | `/:novelId/generation-input` | 生成输入快照 |
| GET | `/generation-request/:requestId` | 生成请求状态 |
| POST | `/deslop`、`/deslop-stream` | 去 AI 化 |
| POST | `/polish`、`/polish-export`、`/polish-save` | 润色、导出和保存 |
| POST | `/chapter-keywords/:novelId/:chapterNumber` | 章节关键字 |
| POST | `/optimize/:novelId`、`/optimize-status/:novelId` | 后台调优 |
| POST | `/editorial-stream`、`/editorial-book/:novelId`、`/editorial-status/:novelId` | 编辑引擎 |

### 写作人格 `/api/persona`

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/`、`/:id` | 列表和详情 |
| POST | `/` | 新建模板 |
| PUT | `/:id` | 更新模板（系统预设仅可改描述与适用题材） |
| DELETE | `/:id` | 删除用户模板 |
| POST | `/:id/clone` | 克隆模板 |
| POST | `/ai-generate` | AI 生成模板 |
| POST | `/from-reference/:refId` | 从已蒸馏参考提炼人格 |

### 参考库 `/api/reference`

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/categories`、`/list`、`/list-by-type` | 分类与列表 |
| POST | `/upload` | 上传并解析参考文件 |
| POST | `/analyze-structure` | 结构分析 |
| POST | `/:id/distill` | 后台风格蒸馏 |
| GET | `/:id` | 参考详情 |
| DELETE | `/:id` | 删除参考 |
| GET | `/fanqie-cookie-status` | 番茄 Cookie 状态 |
| POST / DELETE | `/fanqie-cookie` | 设置 / 清除番茄 Cookie |
| GET | `/fanqie-preview`、`/fanqie-download` | 番茄书籍预览与 TXT 下载 |
| POST | `/fanqie-import` | 导入番茄内容至参考库 |

### 剧本 `/api/screenplay`

| 方法 | 路径 | 用途 |
|---|---|---|
| GET / POST | `/projects` | 项目列表与创建 |
| GET / DELETE | `/projects/:id` | 项目详情与删除 |
| POST | `/projects/:id/export` | 导出 TXT / Markdown / HTML / DOCX |
| POST | `/projects/expand-concept` | 扩展原创创意 |
| POST | `/projects/:id/develop`、`/develop-stream` | 建立剧本圣经与分集大纲 |
| PUT | `/projects/:id/episodes/:episodeNumber/scenes/:sceneNumber` | 场景编辑 |
| POST | `/projects/:id/episodes/:episodeNumber/generate` | 单集生成 |
| GET | `/projects/:id/generation-task` | 任务状态 |
| POST | `/projects/:id/batch/start`、`/batch/progress`、`/batch/cancel` | 批量生成、进度与取消 |
| GET | `/image-config`、`/image-proxy` | 当前账号的生图线路状态与图片代理 |
| POST | `/projects/:id/image-assets/:assetIndex/retry` | 重试失败资产 |

### 写作偏好体系

| 前缀 | 方法 / 路径 | 用途 |
|---|---|---|
| `/api/writing-samples` | GET / POST `/`、`/:id`；POST `/:id/approve`、`/:id/revoke`；DELETE `/:id` | 认可样稿库 |
| `/api/style-revisions` | GET / POST `/`；GET `/:id`、`/compare/:aId/:bId` | 不可变风格版本与对比 |
| `/api/writing-feedback` | GET / POST `/`；POST `/:id/distill`；DELETE `/:id` | 人工修改反馈与偏好提炼 |
| `/api/writing-preferences` | GET / POST `/`；POST `/:id/confirm`、`/:id/dismiss`、`/:id/pause`、`/:id/activate`；DELETE `/:id` | 长期写作偏好 |

### 管理端 `/api/admin`

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/dashboard` | 管理概览 |
| GET / PUT | `/users`、`/users/:id` | 用户列表与状态修改 |
| GET | `/token-usage` | Token 用量归因 |

### 健康状态

`GET /api/health` 返回 API 状态、时间与邮件服务状态，只暴露主机和错误文本，不返回发件邮箱与密码。

## 六、数据模型

| 集合 | Model | 主要内容 |
|---|---|---|
| `users` | User | 邮箱、bcrypt 密码、角色、邀请信息、模型配置（文本线路 + 生图线路） |
| `novels` | Novel | 作品设定、章节、计划、蓝图、上下文、语义记忆、风格版本快照与编辑任务 |
| `writingpersonas` | WritingPersona | 作者声线、语气、规则、词汇、六轴与适用题材 |
| `sysconfigs` | SysConfig | 模型目录、联网取材等通用 KV 配置 |
| `verificationcodes` | VerificationCode | 注册 / 重置验证码与过期时间（TTL 索引） |
| `generationjobs` | GenerationJob | 租约、fencing token、断点草稿与生成事件 |
| `generationtasks` | GenerationTask | 通用创作任务表，供剧本批量任务使用 |
| `chapterversions` | ChapterVersion | 章节历史版本（每章最多保留最近八个） |
| `referencenovels` | ReferenceNovel | 参考库文本、风格档案与结构分析结果 |
| `screenplays` | Screenplay | 剧本圣经、分集、分场、生图资产与任务状态 |
| `writingsamples` | WritingSample | 已认可的短文本样稿及来源与授权状态 |
| `writingfeedbacks` | WritingFeedback | 人工修改原文 / 修改稿与提炼去向 |
| `writingpreferences` | WritingPreference | 经作者确认的长期写作规则 |
| `writingstylerevisions` | WritingStyleRevision | 不可变风格版本（人格快照、样稿与输入预算） |

## 七、部署与开发

服务端从 `server/.env` 读取 `MONGODB_URI`、`JWT_SECRET`、邮件 SMTP、模型线路和可选检索服务配置。Express 默认端口 3000；用户端 Vite 默认 5173，管理端与桌面开发均为 5174，App 端为 5175。用户端、管理端和桌面开发模式通过 Vite 将 `/api` 代理到后端；桌面代理目标可用 `MN_SERVER` 覆盖，打包后的代理目标用 `MN_API_TARGET` 在运行时覆盖。`server/index.js` 不挂载 `express.static`，生产环境的静态文件由 Nginx / Caddy 等外部服务提供，并将 `/api` 反代至 Express；SSE 需关闭代理缓冲。

常用命令（在仓库根目录执行）：

```powershell
npm --prefix server run dev
npm --prefix client run dev
npm --prefix admin run dev
npm --prefix server test
npm --prefix client test
npm --prefix client run check:i18n
npm --prefix client run build
npm --prefix admin run build
npm --prefix desktop run build
npm --prefix desktop run dist
npm --prefix app install --legacy-peer-deps
npm --prefix app run build:h5
```

后端启动前必须确保 MongoDB 可连接，并等待 `GenerationJob` 等稀疏唯一索引就绪；索引未就绪时进程会启动失败，以避免多实例并发写同一本小说。创作功能集成测试需要独立临时测试库：`npm --prefix server run test:creative-integration`。生产环境建议使用已构建的静态文件和进程管理器，并为数据库、JWT、模型密钥与 SMTP 配置安全的环境变量。
