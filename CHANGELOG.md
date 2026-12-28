# 变更记录

本项目的主要变更都记在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [2.0.0] - 2026-12-28

架构大版本升级：直连 NapCat（OneBot v11 反向 WS + HTTP），彻底移除 AstrBot 中间层，并引入主人控制指令、本地 Web 控制台、自然语言提醒、群聊与分场景模型覆盖等能力。

### 新增

- **直连 NapCat（`lib/onebot.js`）**：零第三方依赖 RFC 6455 反向 WebSocket 服务端（默认 `:6199/ws`）+ OneBot HTTP 客户端（默认 `:5700`），服务由 3 个（DSH + AstrBot + NapCat）精简为 2 个（DSH + NapCat）。
- **主人控制指令（`lib/commands.js`）**：仅主人私聊生效，传输层拦截不污染对话历史：支持 `!status`、`!stop`、`!panic`、`!resume`、`!model`、`!compact`、`!remind`。
- **分场景模型覆盖与热切换**：支持独立配置 `groupModel` / `proactiveModel` / `compactModel`，或由主人通过 `!model` / Web 控制台实时切换。
- **本地 Web 控制台（`lib/dashboard.js`）**：挂载在 `http://127.0.0.1:3188/`（强制回环 Host + `X-DSH-Dashboard` 防 CSRF 校验），支持一键急停、分场景模型切换、提醒管理、记忆检索/置顶/归档/恢复、日记时间轴、表情包画廊管理与审计日志查看。
- **主人私聊自然语言提醒（`lib/reminders.js`）**：提供 `reminder_set` / `reminder_list` / `reminder_cancel` 工具，支持一次性与每天/每周周期提醒；到点优先由模型按人设自然开口，失败时降级直发。
- **白名单群聊支持（`lib/group.js`，默认关闭）**：仅在 @、回复机器人消息或叫名时触发，支持内存短期群背景缓冲与按“群号 + 发言者”哈希隔离的群友备注，与私聊记忆完全隔离。
- **短句分条与提前输出（`lib/conversation.js`、`lib/latency.js`）**：支持 1–3 条自然短句气泡与可配置停顿，以及接近上下文预算时的空闲自动整理。
- **自主找主人开聊（`lib/proactive.js`，默认关闭）**：按北京时间 09:00–23:00 节制触发，遵守静默时长、每日上限与等待回复机制。
- **表情包收藏与本地视觉预览（`lib/sticker-library.js`、`lib/media.js`、`scripts/image-preview.py`）**：支持主人挑选收藏表情并按需检索复用，以及基于 Pillow 的本地有界静图/动图预览。
- **日记按需回看与主人自写（`lib/journal-recall.js`）**：主人私聊可启用 `journal_write` 自写与 `journal_read` 按需回看（默认关闭）。
- **戳一戳（poke）自然回应**：白名单私聊与群聊被戳时带冷却自然回应。
- **记忆检索升级（`lib/memory.js`）**：本地 BM25 + 字符 n-gram 混合打分、阶段摘要检索，并预留可选 Embedding 接口（未配置或异常时静默回退本地）。
- **测试扩充**：自动测试扩充至 77 项 Node 测试 + 3 项 Python 视觉测试。

### 变更

- **模块化重构**：拆分 `lib/` 为 `onebot.js`、`commands.js`、`media.js`、`prompt.js`、`tools.js`、`maintenance.js`、`dashboard.js`、`reminders.js`、`group.js`、`conversation.js`、`proactive.js`、`journal-recall.js`、`sticker-library.js`、`latency.js` 等职责清晰的模块。
- **平滑数据兼容**：沿用 `~/.dsh/qq-bridge/` 的 SQLite 记忆库、自我卡、表情包与 `sessions.json`，私聊按尾号自动续接历史会话与记忆键。
- **启动器简化（`scripts/start-persona.ps1`）**：移除 AstrBot 检查与启动逻辑，直接检查 DSH、OneBot 反向 WS 与 NapCat 状态。
- **公开版默认配置保持保守**：`cordis.patch.yml` 继续使用占位符，且 `allowGroup`、`qzoneEnabled`、`stickerEnabled`、`stickerCollectEnabled`、`privateSendEnabled`、`proactiveEnabled`、`journalRecallEnabled` 默认均为 `false`。

### 移除

- 移除 `astrbot_plugin_dsh/` 配套 AstrBot 桥接插件及相关安装依赖。
- 移除旧版桥接辅助模块 `lib/fetchfile.js`、`lib/pure.js` 及对应旧测试。

## [0.11.1] - 2026-10-29

首个公开发布版本。

### 新增

- QQ 私聊的人格模式接入：AstrBot 桥接 + DSH HTTP 入站（`:3188`）。
- 按联系人隔离的记忆：事实库、近期窗口、恢复卡。
- 上下文达到预算时，先写恢复卡再调用 DSH 原生 `/compact`，保持同一 session。
- 封存日记：每天一篇，跨会话只发布受控的心情 / 精力 / 表达倾向。
- 传输层身份授权：主人身份只由 `master_uin` 与 QQ 号比对决定。
- 出站守卫与 `audit.ndjson` 审计。
- Windows 桌面启动器、记忆维护 CLI、本地表情包生成脚本。
- 64 项自动测试。

### 变更

- QQ 空间发布、主动私聊和表情包发送默认关闭；QQ 空间可见范围为仅自己可见。
- 默认配置、人设与身份文件改写为通用示例，不含任何真实账号或私人称呼。
- 不设置上游自动更新源，避免市场更新覆盖本地修改。

### 移除

- 原开发者的账号默认值、私人称呼、本机路径与历史联调材料。
- 调试注释中的真实群号与会话 ID。

### 已知限制

- 只在 Windows + 同机同账户布局下验证。
- 未在干净机器上做端到端 QQ 登录验证。