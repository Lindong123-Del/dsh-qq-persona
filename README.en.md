# dsh-qq-persona

A direct [NapCat](https://github.com/NapNeko/NapCatQQ) (OneBot v11 reverse WebSocket + HTTP) QQ persona plugin for DeepSeek Harness (DSH) — **no AstrBot layer required** as of v2.0.

The point of this project is *continuity of one character*: stable personality from a self-card you write yourself, isolated per-contact and per-group memory (hybrid BM25 + n-gram with optional Embedding fallback), recovery cards written before in-place native `/compact`, and a sealed private journal that only publishes a constrained mood/energy state.

**This repository ships no character.** Persona, account IDs, tokens, chat history and memory databases are all yours and stay on your machine.

## Features (v2.0)

- **Direct NapCat OneBot v11 integration**: built-in zero-dependency RFC 6455 reverse WebSocket server (`:6199/ws`) + HTTP client (`:5700`), reducing the stack from 3 services to 2 (DSH + NapCat)
- **100% compatible local storage**: reuses `~/.dsh/qq-bridge/` SQLite memory, self-card, stickers and `sessions.json`
- **Isolated private & group memory**: hybrid BM25 + character n-gram retrieval, rolled-up episode summaries, and optional Embedding API with silent local fallback
- **Recovery cards & idle compaction**: saves a recovery card and runs DSH's native `/compact` in place during idle windows (with pre-reply fallback)
- **Master control commands** (private chat from `master_uin` only, intercepted at transport layer): `!status`, `!stop`, `!panic`, `!resume`, `!model`, `!compact`, `!remind`
- **Per-scenario model overrides**: configure `groupModel` / `proactiveModel` / `compactModel` or switch live via `!model` / Web dashboard
- **Local Web dashboard**: served on `http://127.0.0.1:3188/` (loopback Host check + `X-DSH-Dashboard` CSRF guard) for panic toggle, model switching, reminders, memory management, journal timeline, sticker gallery, and audit log
- **Natural-language reminders**: `reminder_set` / `reminder_list` / `reminder_cancel` tools for one-off or daily/weekly reminders in master private chat
- **Poke responses**: natural replies to pokes in allowlisted chats with cooldown
- **Outbound guard & audit log**: blocks phone numbers, e-mails, URLs, local paths and secret patterns before text leaves the process; logs events to `audit.ndjson`
- **Optional, off by default**: allowlisted group chat, proactive messaging, QZone posting (self-visible), outbound private sends, sticker sending/collection, and on-demand journal recall

> **Note:** This project is for personal use and learning only. It is not a product, and no commercial or hosted service is offered. See [Compliance](#compliance).

---

## Architecture

```text
QQ / NapCat ──OneBot v11 WS (:6199/ws)──▶ dsh-qq-persona ──▶ DSH persona agent
            ◀──OneBot HTTP (:5700)───────  (:3188 dashboard & /health)
```

Tested on **Windows, all services on one machine under one system account**, with everything bound to `127.0.0.1`.

## Quick start

Full setup (DSH, NapCat install, wiring, upgrading from 0.11.x, and troubleshooting) is in the Chinese guide [`安装与使用说明.md`](安装与使用说明.md). Minimal path:

1. Fill `provider` and `model` in `cordis.patch.yml` with real IDs from your DSH install — **no API key, and not the display name**.
2. Copy `examples/*` into `%USERPROFILE%\.dsh\qq-bridge\` (`secrets.json`, `self\self.card.md`, `self\self.json`) and fill in your own `master_uin`, `bot_uin`, `napcat_http_token`, and `napcat_ws_token`.
3. Install the plugin with `dsh plugin --profile desktop add "link:D:/path/to/dsh-qq-persona"`, then restart DSH.
4. Configure NapCat with a OneBot v11 reverse WebSocket client pointing to `ws://127.0.0.1:6199/ws` (using `napcat_ws_token`) and an HTTP server on `127.0.0.1:5700` (using `napcat_http_token`).
5. Private-message the bot from your own account (no command prefix needed), or open `http://127.0.0.1:3188/` for the local dashboard.

## Privacy and security

- No real QQ numbers, group IDs, contact lists, API keys, conversations, memory databases, journals or media in this repository.
- Health/dashboard (`:3188`) and OneBot reverse WS (`:6199/ws`) listen on loopback (`127.0.0.1`) only; secrets and data stay under `~/.dsh`.
- Dashboard enforces loopback `Host` verification and `X-DSH-Dashboard` CSRF header.
- Journals are sealed; only a small, typed state crosses contacts automatically.
- Group chat, QZone (self-visible), proactive messaging, outbound private sends, stickers and journal recall are off by default.
- Outbound guard runs before the model's text leaves the process.

See [`SECURITY.md`](SECURITY.md) for reporting and [`脱敏说明.md`](脱敏说明.md) for exactly what this repository does and does not contain.

## Development

```bash
npm test               # 77 Node tests (Windows path assertions run on Windows)
npm run test:vision    # 3 Python vision preview tests (requires Pillow)
```

Requires Node.js with `node:sqlite` (22.13+ recommended). Numbers, `example` paths and dummy keys in the tests are guard fixtures, not real data.

## Compliance

**This project is for personal use and learning research only.** It is not a product, and offers no commercial, hosted, or supported service.

- It exists as a personal, self-hosted entry point for learning DSH plugin development and the OneBot v11 protocol.
- Automating a QQ account may violate Tencent's terms of service; any account restriction or ban is the user's own risk. Check the laws and platform rules that apply to you before use.
- Do not use it for commercial operations, bulk accounts, mass marketing, impersonation, harassment, or anything that harms others. The outbound guard is a backstop, not a substitute for your own judgment.
- Run it on your own account and your own machine only; do not deploy it as a public service for others.
- The software is provided "AS IS" under the MIT license, without warranty of any kind. The authors and contributors accept no liability for any direct or indirect loss arising from its use.

## Acknowledgements

| Project | Role here |
|---|---|
| **[NapCat](https://github.com/NapNeko/NapCatQQ)** | OneBot v11 implementation on top of NTQQ. Handles QQ login and connects directly to this plugin via reverse WS and HTTP |
| **[CCYellowStar2/astrbot_plugin_dsh](https://github.com/CCYellowStar2/astrbot_plugin_dsh)** | Upstream origin of the early DSH bridge design; MIT notice preserved |
| **DeepSeek Harness (DSH)** | The host this plugin runs under as a bundle, providing sessions, native `/compact`, and the plugin mechanism |

## License

MIT — see [`LICENSE`](LICENSE). Upstream notices are preserved.