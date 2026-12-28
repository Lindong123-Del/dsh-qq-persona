# dsh-qq-persona

**把 DeepSeek Harness 里的同一个角色直连接进 QQ。** v2.0 通过内置 OneBot v11 反向 WebSocket 与 HTTP 客户端直接对接 [NapCat](https://github.com/NapNeko/NapCatQQ)（不再需要 AstrBot 中间层），用按联系人/群隔离的记忆、恢复卡和封存日记维持连续性；性格完全由使用者自己写的 `self.card.md` 决定。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-2.0.0-blue)](CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-80%20passed-brightgreen)](test/)

> **English:** See [README.en.md](README.en.md). `dsh-qq-persona` v2.0 directly bridges a DeepSeek Harness persona agent to QQ via NapCat (OneBot v11 reverse WebSocket + HTTP) with no AstrBot layer. It provides isolated private/group memory, recovery cards with in-place native `/compact`, sealed journals, master control commands, natural-language reminders, and a local loopback Web dashboard. This repository ships no character, account, or conversation data.

> **声明：本项目仅供个人使用与学习研究，不提供任何商业服务或托管服务。** 请勿用于商业运营、批量账号、群发营销、冒充他人或其他违反平台规则的用途。详见 [合规与免责](#合规与免责)。

---

## 这是什么

一个独立的 DeepSeek Harness（DSH）插件，直接接管 NapCat 的 OneBot v11 连接，服务从 3 个精简为 2 个（DSH + NapCat）：

```text
QQ / NapCat ──OneBot v11 反向 WS (:6199/ws)──▶ dsh-qq-persona ──▶ DSH persona agent
            ◀──OneBot HTTP (:5700)────────────  (:3188 控制台与 /health)
```

所有服务默认跑在同一台 Windows 机器、同一个系统账户下，只监听 `127.0.0.1`。

### v2.0 核心特性

| 特性 | 说明 |
|---|---|
| **直连 NapCat，无需 AstrBot** | 零第三方依赖 RFC 6455 反向 WS 服务端直接接管 NapCat 连接，数据与旧版 `~/.dsh/qq-bridge/` 100% 兼容 |
| **同一角色跨会话连续** | 稳定性格来自你自己的 `self.card.md`；重启或换会话后仍从同一角色继续 |
| **按联系人 / 群隔离的记忆** | 本地 BM25 + 字符 n-gram 混合检索与阶段摘要召回，预留可选 Embedding 接口（异常自动静默回退本地） |
| **恢复卡与空闲原生压缩** | 接近预算空闲时提前保存恢复卡并调用宿主 `/compact`，保持同一 session；连续聊天保留回复前兜底 |
| **主人控制指令** | 仅主人私聊生效，传输层直接拦截不污染记忆：`!status`、`!stop`、`!panic`、`!resume`、`!model`、`!compact`、`!remind` |
| **分场景模型热切换** | 支持独立配置 `groupModel` / `proactiveModel` / `compactModel`，可通过 `!model` 或控制台实时切换 |
| **本地 Web 控制台** | 挂在 `http://127.0.0.1:3188/`（强制回环 Host + CSRF 校验），可管理急停、模型、提醒、记忆、日记、表情包与审计日志 |
| **自然语言提醒** | 主人私聊支持 `reminder_set` / `reminder_list` / `reminder_cancel`，支持一次性与每天/每周周期提醒 |
| **封存日记与状态继承** | 日记正文留在本地封存区，自动跨会话继承受控的心情/精力/表达倾向（约 24 小时）；主人按需回看默认关闭 |
| **戳一戳自然回应** | 白名单私聊与群聊被戳时带冷却（默认 60 秒）自然回应 |
| **传输层授权与出站守卫** | 主人身份只由 `master_uin` 与传输层 QQ 号比对决定；手机号、邮箱、链接、本机路径、密钥默认拦截并写 `audit.ndjson` |
| **可选能力（默认关闭）** | 白名单群聊、自主找主人开聊、QQ 空间发布、主动私聊、表情包发送与收藏、日记回看，均需自行开启 |

## 目录结构

```text
dsh-qq-persona/
├── lib/                     DSH 插件核心（OneBot 直连、控制指令、控制台、提醒、记忆、群聊、守卫等）
├── cordis.patch.yml         插件空白默认配置：先填 provider / model
├── examples/                空白密钥配置、通用人设、短期状态示例
├── templates/               日记、私聊恢复卡、群聊卡与群恢复卡模板
├── scripts/                 Windows 桌面启动器、记忆维护 CLI、视觉预览与表情包生成
├── test/                    77 项 Node 自动测试 + 3 项 Python 视觉测试
├── docs/                    性格与续聊、短句/主动/群聊、表情包收藏说明
├── 安装与使用说明.md         ⭐ 第一次安装或从 0.11.x 升级从这里开始
└── 脱敏说明.md              隐私边界与本仓库存放内容说明
```

## 快速开始

完整步骤（含 DSH、NapCat 的安装与配置、从 0.11.x 升级、排障表）见 **[安装与使用说明.md](安装与使用说明.md)**。最小路径：

```powershell
# 1. 填配置：把 cordis.patch.yml 中的占位符替换成 DSH 里已配置的 ID（不要填 API key，也不要填界面显示名）
#    provider: YOUR_DSH_PROVIDER_ID / model: YOUR_MODEL_ID

# 2. 初始化自己的身份文件与人设
$personaDataRoot = Join-Path $env:USERPROFILE '.dsh\qq-bridge'
New-Item -ItemType Directory -Path (Join-Path $personaDataRoot 'self') -Force | Out-Null
Copy-Item '.\examples\secrets.example.json'  (Join-Path $personaDataRoot 'secrets.json')
Copy-Item '.\examples\self.card.example.md'  (Join-Path $personaDataRoot 'self\self.card.md')
Copy-Item '.\examples\self.example.json'     (Join-Path $personaDataRoot 'self\self.json')

# 3. 填写 ~/.dsh/qq-bridge/secrets.json 中的 master_uin、bot_uin、napcat_http_token、napcat_ws_token

# 4. 以 link: 方式装进 DSH，然后重启 DSH
dsh plugin --profile desktop add "link:D:/path/to/dsh-qq-persona"

# 5. 确认插件已加载（只证明加载成功，不代表模型和 QQ 也通了）
Invoke-RestMethod 'http://127.0.0.1:3188/health'
```

然后在 NapCat 中配置：
- **OneBot v11 反向 WebSocket 客户端**：连接 `ws://127.0.0.1:6199/ws`，Token 与 `secrets.json` 的 `napcat_ws_token` 一致；
- **OneBot v11 HTTP 服务器**：监听 `127.0.0.1:5700`，Token 与 `secrets.json` 的 `napcat_http_token` 一致。

用**你自己的主号**给机器人发普通私聊即可，不需要任何前缀；也可以在浏览器打开 `http://127.0.0.1:3188/` 使用本地 Web 控制台。

## 主人控制指令

仅主人私聊生效，传输层直接拦截，不进入对话历史与记忆：

- `!status`：查看 WS / QQ 在线状态、急停状态、当前分场景模型、会话轮数与压缩健康度
- `!stop`：中止当前正在生成的回复与维护任务
- `!panic` / `!resume`：全局急停与恢复（持久化）
- `!model [private|group|proactive|compact|all] [provider/model|reset]`：查看或热切换模型
- `!compact`：立即保存恢复卡并执行原生 `/compact`
- `!remind [list|del <id>|clear]`：查看或取消待触发提醒

## 配置要点

| 位置 | 填什么 |
|---|---|
| `cordis.patch.yml` | `provider` / `model`：DSH 中的实际 ID；`allowUsers` 空表即只允许 `master_uin` |
| `~/.dsh/qq-bridge/secrets.json` | `master_uin`（你的 QQ 号）、`bot_uin`（机器人 QQ 号）、`napcat_http_token`、`napcat_ws_token`（与 NapCat 对应配置一致） |
| `~/.dsh/qq-bridge/self/self.card.md` | 角色的名字、气质、表达习惯、边界——**性格由你设定** |
| `~/.dsh/qq-bridge/self/self.json` | 初始心情、精力、活泼程度 |

详细字段与高级功能见 [安装与使用说明.md](安装与使用说明.md)、[docs/continuity-template.md](docs/continuity-template.md)、[docs/conversation.md](docs/conversation.md) 与 [docs/sticker-collection.md](docs/sticker-collection.md)。

## 隐私与安全设计

- **不采集**：仓库不含任何真实 QQ 号、群号、联系人名单、API key、聊天记录、记忆库、日记或媒体文件。
- **本地优先**：健康检查、Web 控制台与 OneBot 反向 WS 只监听 `127.0.0.1`；密钥与数据都留在本机 `~/.dsh` 下。
- **控制台防 CSRF**：本地控制台强制校验回环 `Host` 与 `X-DSH-Dashboard` 请求头。
- **最小发布与隔离**：日记正文不出封存区；私聊、群聊、不同联系人之间记忆严格隔离。
- **默认保守**：群聊、QQ 空间（仅自己可见）、主动私聊、自主开聊、表情包、日记回看均默认关闭。
- **出站守卫**：联系方式、链接、本机路径、密钥默认被拦，不依赖模型自觉。

安全问题的报告方式见 [SECURITY.md](SECURITY.md)。

## 已知限制

- 只在 **Windows + 同机同账户** 的布局下验证过；Docker、分机、多账户部署需自行处理网络与共享路径。
- 启动器默认检查固定端口（`3188`/`6199`/`6099`/`5700`），改动端口需保持配置一致。
- 自动整理与可选功能（日记、提醒润色、自主开聊、视觉理解）会产生额外模型请求，实际成本请按模型用量观察。
- 本仓库未在干净机器上做过端到端 QQ 登录验证；使用者需自行完成软件安装与联调。

## 开发与测试

```bash
npm test                 # 77 项 Node 自动测试（Windows 路径测试需在 Windows 运行）
npm run test:vision      # 3 项 Python 视觉预览测试（需 Pillow）
npm run memory -- umos   # 本机记忆维护 CLI
```

需要支持 `node:sqlite` 的 Node.js（建议 22.13+）。测试里的手机号、`example` 路径和假密钥都是守卫测试夹具，不是真实数据。

贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 合规与免责

**本项目仅供个人使用与学习研究。** 它不是产品，不提供商业服务、托管服务或任何形式的支持承诺。

- 本项目仅为个人自托管的助手接入口，用于学习 DSH 插件开发与 OneBot 协议实践。
- QQ 账号自动化可能违反腾讯的服务条款，账号被限制、封禁的风险由使用者自行承担。使用前请自行确认所在地区的法律法规与平台规则。
- 禁止用于商业运营、批量账号、群发营销、冒充他人、骚扰或任何侵犯他人权益的用途；出站守卫只做兜底，不替代使用者的判断。
- 请只在自己的账号、自己的设备上使用；不要部署成面向他人的公开服务。
- 软件按 MIT 许可「按原样」提供，不附带任何明示或暗示的担保。因使用本项目产生的任何直接或间接损失，作者与贡献者不承担责任。

## 致谢

这个项目建立在几个优秀的开源项目之上，没有它们就不可能存在：

| 项目 | 在此处的作用 |
|---|---|
| **[NapCat](https://github.com/NapNeko/NapCatQQ)** | 基于 NTQQ 的 OneBot v11 协议实现。负责 QQ 登录与消息收发，通过反向 WS 与 HTTP API 与本插件直连 |
| **[CCYellowStar2/dsh-astrbot-ingress](https://github.com/CCYellowStar2/astrbot_plugin_dsh)** | 早期 DSH 桥接设计的上游来源，MIT 版权声明已完整保留 |
| **DeepSeek Harness（DSH）** | 本插件作为它的 bundle 运行，使用其会话、原生 `/compact` 与插件机制 |

如果这些项目对你有帮助，请优先给它们点 star。

## 许可证

MIT，见 [LICENSE](LICENSE)。上游版权声明已完整保留。