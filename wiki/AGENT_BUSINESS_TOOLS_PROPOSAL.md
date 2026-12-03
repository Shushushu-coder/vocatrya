# Agent 本地业务工具补齐清单（提案 / 实施台账）

- **状态**：`IN_PROGRESS / PARTIAL`（2026-12-03 更新：P0 三项共 6 个工具、P1/P2 登记的 8 个只读 + 7 个聚合写工具均已实现并合入主线，自动化定向验证通过，**待 Windows Electron 桌面验收**；`generate_cover_letter` 的 fresh-native / 原生 MCP 恢复仍按 2.8 保持未接入，待独立 canonical 合同设计）
- **适用范围**：Vocatrya 内置 Agent 的本地业务工具面（同时覆盖 `src/lib/agent/tools/index.ts` 与 Codex 原生 MCP 桥 `src/lib/agent/nativeBusinessMcp.server.ts`）
- **关联基线**：
  - 统一多角色与白名单约束：[`AGENT_UNIFIED_CHAT_PROPOSAL.md`](./AGENT_UNIFIED_CHAT_PROPOSAL.md)、`src/lib/agent/agentRoles.ts`
  - Harness 与原生 MCP 桥接：[`HARNESS_OPTIMIZATION_ROADMAP.md`](./HARNESS_OPTIMIZATION_ROADMAP.md)、`src/lib/agent/nativeBusinessMcp.server.ts`
  - 归档不可读不变量：[`ARCHIVE_CONTRACT_PROPOSAL.md`](./ARCHIVE_CONTRACT_PROPOSAL.md)（D6：AI 完全不可读归档内容）

---

## 1. 当前已支持的本地业务工具基线

截至 2026-12-03，核心本地业务工具覆盖以下 **31 项**（另含 Notion / 飞书扩展工具与 `suggest_role`）：

| 类别 | 工具名 | 覆盖范围 | 备注 |
| --- | --- | --- | --- |
| 只读 | `list_jobs` / `get_job` | 查看「我的职位」列表与单个职位详情 | 三角色共享；仅读，不改写 |
| 只读 | `list_questions` | 按关键词与精确标签筛选面试题库 | **P0-1 已合入（待桌面验收）**；三角色共享，排除软删/非活跃 |
| 只读 | `list_interviews` | 查看指定职位或近期真实面试轮次、准备要点与已保存复盘 | **P0-3 已合入（待桌面验收）**；三角色共享，遵循 D6 归档不可读 |
| 只读 | `get_resume` | 读取用户简历文本 | 三角色共享；仅读 |
| 只读 | `today_plan_read` | 读取当前会话今日待办，及少量任务/截止日/待复盘摘要 | 不覆盖全局 Tasks 完整读写 |
| 只读 | `search_past_conversations` | 检索历史对话 | 受设置开关控制 |
| 只读 | `read_webpage` | 读取用户显式提供的 URL 页面 | 显式 URL 守卫 |
| 只读 | `list_tasks` | 读取全局 Tasks 页面任务，支持状态、关键词与分页 | **P1 已合入（待桌面验收）**；三角色共享 |
| 只读 | `list_job_notes` | 按当前 runtime mode 读取 canonical 或 legacy 职位笔记 | **P1 已合入（待桌面验收）**；三角色共享，遵循归档与 fresh/AB 门控 |
| 只读 | `list_reminders` | 读取用户提醒，含用户自定义提醒 | **P1 已合入（待桌面验收）**；三角色共享 |
| 只读 | `list_contacts` | 读取用户全局联系人及公司关联 | **P1 已合入（待桌面验收）**；三角色共享；不含职位挂载关系 |
| 只读 | `get_application_profile` | 读取网申资料、求职偏好与 career material 元数据 | **P1 已合入（待桌面验收）**；受 career data read gate 控制，不暴露敏感值 |
| 只读 | `list_resume_variants` | 读取简历变体元数据；可按变体读取当前版本结构 | **P2 已合入（待桌面验收）**；默认隐藏归档变体 |
| 只读 | `get_job_search_metrics` | 读取非 AI 求职统计、状态分布、跟进窗口与任务计数 | **P2 已合入（待桌面验收）**；family-aware，conversion/ratio 首版 deferred |
| 只读 | `list_automations` | 读取职位抓取自动化配置、状态与调度信息 | **P2 已合入（待桌面验收）**；三角色共享 |
| 写入 / 生成 | `add_job` | 新增职位记录（canonical / legacy） | Pilot；需审批 |
| 写入 / 生成 | `update_job` | 更新已保存职位的可编辑字段（canonical / legacy） | **P0-2 已合入（待桌面验收）**；Pilot 专属，全模式强审批，拒绝已归档 |
| 写入 / 生成 | `update_application_status` | 推进职位投递状态与记录/幂等更新流程环节（canonical / legacy） | **P0-2 已合入（待桌面验收）**；Pilot 专属，全模式强审批，拒绝已归档 |
| 写入 / 生成 | `questions_write` | 批量拆题入库（`create`，去重+自动建标签）与编辑单题（`update`） | **P0-1 已合入（待桌面验收）**；Pilot 专属，全模式强审批 |
| 写入 / 生成 | `interview_write` | 维护真实面试轮次（`upsert_round`）、准备要点（`save_prep`）与复盘（`save_reflection`） | **P0-3 已合入（待桌面验收）**；Pilot 专属，全模式强审批 |
| 写入 / 生成 | `today_plan` | 增删改今日计划清单（会话级） | 可撤销 |
| 写入 / 生成 | `review_resume` | 对简历生成结构化评审 | Insight 专属 |
| 写入 / 生成 | `match_job` | 对当前打开的职位执行匹配分析并落库 | Insight 专属，需审批 |
| 写入 / 生成 | `task_write` | 聚合创建、更新、完成、取消全局 Tasks | **P1 已合入（待桌面验收）**；Pilot 专属，全模式强审批 |
| 写入 / 生成 | `job_note_write` | 聚合新增/更新职位笔记，按 runtime mode 写入 canonical 或 legacy 表 | **P1 已合入（待桌面验收）**；Pilot 专属，全模式强审批 |
| 写入 / 生成 | `reminder_write` | 聚合创建/取消用户自定义提醒 | **P1 已合入（待桌面验收）**；Pilot 专属，全模式强审批 |
| 写入 / 生成 | `save_contact` | 创建或更新全局联系人，并按公司名解析/创建公司引用 | **P1 已合入（待桌面验收）**；Pilot 专属；不挂载职位 |
| 写入 / 生成 | `update_application_profile` | 更新白名单网申资料、求职偏好或 career material | **P1 已合入（待桌面验收）**；Pilot 专属，受 career data write gate 与素材清洗约束 |
| 写入 / 生成 | `resume_variant_write` | 创建/重命名/绑定简历变体，并编辑 DRAFT header/section/item/expression | **P2 已合入（待桌面验收）**；Pilot 专属，不可变版本拒绝写入 |
| 写入 / 生成 | `automation_write` | 聚合保存或启停职位抓取自动化 | **P2 已合入（待桌面验收）**；创建仍需 legacy Resume，canonical variant 不可替代 |
| 写入 / 生成 | `generate_cover_letter` | 为当前职位生成求职信 | 仅旧非 fresh-native 路径保留；fresh-native 与原生 MCP 链路当前未注册 |

---

## 2. 本地业务工具实施进度与待补齐清单

### P0 · 最高频直接缺口（已合入 `main@4a4a63c5`，待桌面验收）

#### 2.1 面试题库（Questions & Tags）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **合入记录**：分支 `agent-tools-questions`（`0aa98536`）经 `a02bf5fb` 合入 `main`；自动化测试（`__tests__/agentQuestionTools.spec.ts`、权限与原生 MCP 桥测试）与 lint/tsc 通过。
- **已落地工具**：
  - 只读：`list_questions`（关键词/精确标签筛选、分页、排除软删/非活跃/跨用户数据，三角色共享）
  - 写入：`questions_write`（聚合 `action: "create" | "update"`；`create` 支持最多 20 条批量入库、库内及批内去重、自动解析/创建标签；`update` 按字段更新/清空答案/替换标签；Pilot 专属，所有权限模式均强制审批并走 `checkpointConversationTool` + 原生 MCP 提案执行）
- **现有业务实现**：`src/actions/question.actions.ts`、`src/actions/tag.actions.ts`、`src/lib/questions/createQuestionFromNames.ts`、`src/lib/questions/updateQuestionFromNames.ts`

#### 2.2 职位更新与投递进度推进（Job & Application）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **合入记录**：分支 `agent-tools-job-progress`（`5f1eac4c`）经 `4a4a63c5` 合入 `main`；自动化测试（`__tests__/agentJobProgressWrites.spec.ts`、权限与原生 MCP 桥测试）与 lint/tsc 通过。
- **已落地工具**：
  - 写入：`update_job`（canonical + legacy 双路径字段更新，`deadlineOn`/`dueDate` 互斥校验，拒绝已归档职位）
  - 写入：`update_application_status`（canonical + legacy 双路径推进投递总状态，canonical 侧支持记录与幂等更新流程环节，状态枚举不含 `archived`，拒绝已归档职位）
- **权限与审批**：Pilot 专属（排除 `role === null`），全权限模式强审批，走统一审批提案与双路径回执。

#### 2.3 面试记录、面试准备与复盘（Interview & Debrief）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **合入记录**：分支 `agent-tools-interviews`（`89b79fb1`）合入 `main`；自动化测试（`__tests__/agentInterviewTools.spec.ts`、权限与原生 MCP 桥测试）与 lint/tsc 通过。
- **模型映射修正**：实际数据模型落在 canonical `ApplicationProcessStep`（`category=INTERVIEW`）与 `ApplicationInterviewDetail`（准备要点存于 `structuredData.prep`，复盘存于 `reflectionText` / `reflectionItems` / `reflectionCompletedAt`），而非模拟面试练习 `interview.actions.ts`。
- **已落地工具**：
  - 只读：`list_interviews`（按 `jobId`/当前页职位或近期全局列出真实面试轮次、准备与复盘，遵循 D6 归档边界，三角色共享）
  - 写入：`interview_write`（聚合 `action: "upsert_round" | "save_prep" | "save_reflection"`，遵循账号时区语义与幂等 upsert；三角色中仅 Pilot 可写，全权限模式强审批）
- **留待后续裁定项**：`reflect` 角色暂不开放复盘写入口（默认仅只读）；`role === null` 历史通用助手当前仍保留 `interview_write`（与 2.1/2.2 排除 `role === null` 存在细微差异，后续按需统一）。

---

### P1 · 工作台闭环缺口（跟进、任务与网申素材）

#### 2.4 全局待办任务（Tasks 页面）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **现有业务实现**：`src/actions/task.actions.ts`；Agent 执行层位于 `src/lib/agent/businessP1P2.ts`。
- **已落地工具**：
  - 只读：`list_tasks`（状态、关键词、分页读取全局 Tasks；用户隔离；三角色共享）
  - 写入：`task_write`（聚合 `action: "create" | "update" | "complete" | "cancel"`；支持标题、描述、状态、优先级、完成度与 date-only 截止日；写入归 Pilot，所有权限模式强审批）
- **当前合同边界**：第一版不开放 `jobId` / `interviewId` 关联字段；如需职位/面试关联任务，后续需先对齐 Tasks 页面现有数据合同再扩展 schema。

#### 2.5 职位关联笔记、提醒与联系人（Notes / Reminders / Contacts）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **现有业务实现**：`src/actions/note.actions.ts`、`src/actions/reminder.actions.ts`、`src/actions/contact.actions.ts`。
- **已落地工具**：
  - 只读：`list_job_notes` / `list_reminders` / `list_contacts`
  - 写入：`job_note_write`（聚合 `add | update`）、`reminder_write`（聚合 `create | cancel`）、`save_contact`（创建或按 `contactId` 更新）
- **职位笔记 runtime 合同**：对齐 `note.actions.ts`：按 `resolveCareerRuntimeMode` 与 AB note surface 分流 canonical `JobOpportunityNote` 或 legacy `Note`；fresh + `resume_v1` / disabled 等受限模式不得 fallback legacy；canonical 写要求 full AB capability；legacy 写继续走 legacy write gate；归档职位不可读不可写。
- **提醒合同**：Agent 创建的是 `USER_DEFINED` 独立提醒；reconciliation 与备份导入均不得把它误当 derived-source orphan 取消。
- **联系人合同**：`save_contact` 仅维护用户名下全局联系人及按公司名解析/创建的 `Company` 关联；**不挂载 canonical job，也不新增 canonical `JobContact` schema**。工具 schema 与 prompt 均不得暗示职位挂载能力。

#### 2.6 网申资料（Application Profile）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **现有业务实现**：`src/actions/applicationProfile.actions.ts`、`src/actions/careerProfileTabs.actions.ts`。
- **已落地工具**：
  - 只读：`get_application_profile`（candidate profile、job-search preference 与 career material 元数据；敏感身份、 referee、附件与紧急联系人值不暴露）
  - 写入：`update_application_profile`（`section: "candidate_profile" | "job_search_preference" | "material"`；白名单字段更新；Pilot 专属，全模式强审批）
- **守卫与清洗**：读写分别走 `assertCareerDataReadable` / `assertCareerDataWritable`；material detail 复用 `sanitizeApplicationMaterialDetail`，标题派生复用 `resolveApplicationMaterialTitle`，与页面表单校验一致；禁止通过 detail patch 写 `tagId` 等受保护字段。

---

### P2 · 半程能力补齐与分析/自动化扩展

#### 2.7 简历版本编辑与定制保存（Resume Variants）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **现有业务实现**：`src/actions/resumeVariant.actions.ts`、`src/actions/profile.actions.ts`、`src/actions/resumeEvidenceSave.actions.ts`。
- **已落地工具**：
  - 只读：`list_resume_variants`（变体元数据；`variantId + includeContent` 可读取当前版本 header 与 section/item/expression 结构，默认隐藏归档变体）
  - 写入：`resume_variant_write`（聚合 `create | rename | set_target_job | update_header | create_section | update_section | create_item | update_item | create_expression | update_expression`）
- **合同边界**：只能编辑 `DRAFT`；`FROZEN` / `SUBMITTED` / `ARCHIVED` 版本保持不可变；header 更新按字段合并；写能力受 resume/career capability gate 控制。本工具提供结构化草稿编辑与保存，不是完整 AI 岗位定制重写闭环；后者仍需与 RW2 岗位定制简历规划对齐。

#### 2.8 求职信生成（Cover Letter）— `DEFERRED / NOT IMPLEMENTED`
- **现有业务实现**：`src/actions/coverLetter.actions.ts`、`src/lib/agent/tools/generateCoverLetter.ts`。
- **当前状态**：仅在旧非 fresh-native 路径注册；fresh-native 主链路及 `vocatrya_business` 原生 MCP 桥均未开放，本轮明确不硬接。
- **后续方向**：先独立设计 canonical cover-letter 绑定、保存、版本、审批与结果落库合同，再决定是否重新纳入主链路与原生 MCP 桥。

#### 2.9 数据看板与投递统计（Analytics / Activity）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **现有业务实现**：`src/actions/dashboard.actions.ts`、`src/actions/activity.actions.ts`。
- **已落地工具**：
  - 只读：`get_job_search_metrics`（非 AI 事实统计；family-aware `ab / legacy / blocked`；active job 统计排除 archived；windowed application facts 保留历史事实；follow-up 口径为 overdue + today + next 7 days）
- **当前合同边界**：首版按 [`P2_CAREER_INSIGHTS_CONTRACT_PROPOSAL.md`](./P2_CAREER_INSIGHTS_CONTRACT_PROPOSAL.md) 延迟 conversion/ratio 指标；legacy 模式明确降级，blocked 模式诚实返回不可用范围，不用假指标填充。

#### 2.10 自动化规则管理（Automations）— `IMPLEMENTED / MERGED（待 Windows Electron 桌面验收）`
- **现有业务实现**：`src/actions/automation.actions.ts`。
- **已落地工具**：
  - 只读：`list_automations`
  - 写入：`automation_write`（聚合 `action: "save" | "toggle"`；`save` 创建或更新，`toggle` pause/resume；Pilot 专属，全模式强审批）
- **legacy Resume 边界**：`Automation.resumeId` 当前仍引用 legacy `Resume`；fresh-native 纯新库可能没有可绑定 Resume，因此创建 automation 可能不可用。已有 automation 的查看、更新与启停不受影响；canonical resume variant 不能替代 legacy Resume id，工具描述与错误提示必须明确防止模型反复重试。

---

## 3. 实施共性约束（未来立项时必核对）

1. **双路径对齐**：新增本地业务工具须同时接入标准工具注册表（`src/lib/agent/tools/index.ts`）与 Codex 原生业务 MCP 桥（`src/lib/agent/nativeBusinessMcp.server.ts`），避免用户在原生 Codex 会话下出现“对话说已保存但未落库”。
2. **原生 MCP 工具数量上限**：`src/lib/agent/nativeBusinessMcp.server.ts` 的 `NATIVE_BUSINESS_TOOLS_MAX` 已同步调整为 `48`，并与 `desktop/main/runtime/native-session.js`、`desktop/main/runtime/execute-server.js` 的上限校验一致。该上限是本阶段接受的临时扩展；后续 Notion / 飞书 / 业务工具继续增长时，应评估按角色裁剪、确定性优先级或按需工具发现，并继续优先采用聚合型工具设计。
3. **审批与幂等**：所有业务写工具统一走 `toolPermissions.ts` 与 `operationProposal.ts` 非阻塞审批提案机制，禁止绕过审批或静默写库；P1/P2 聚合业务写在所有权限模式下保留审批卡。
4. **Prompt 与能力诚实边界**：每新增一类工具，需同步更新 `src/lib/agent/prompt.ts` 的能力/限制声明与 `src/lib/agent/agentRoles.ts` 角色白名单，并保持 `ARCHIVE_CONTRACT_PROPOSAL.md` 的 D6 归档不可读不变量。
