# 贡献指南

感谢你愿意改进这个项目。它是一个**本地、单人使用**的直连 OneBot 人格插件，请保持这个前提来设计改动。

## 开始之前

1. 先看 [安装与使用说明.md](安装与使用说明.md)，确保你能在本地跑通。
2. 跑一遍 `npm test`（77 项）与 `npm run test:vision`（3 项），确认基线全部通过。
3. 涉及行为变更的改动，请先开 issue 说明问题与预期，避免大改后才发现方向不同。

## 开发环境

- Node.js 22.13+（需要 `node:sqlite`）
- Python 3.10+ 与 Pillow（仅本地视觉预览脚本 `scripts/image-preview.py` 与表情包生成脚本 `scripts/make-stickers.py`）
- PowerShell 7 或 Windows PowerShell 5.1（启动器脚本）

```bash
npm test                           # 77 项 Node 自动测试
npm run test:vision                # 3 项 Python 视觉预览测试
node scripts/memory-cli.mjs umos   # 本机记忆维护 CLI
```

## 提交规范

- 一次提交只做一件事；提交信息用中文或英文都可以，但要说清「改了什么、为什么」。
- 新增行为请补测试，测试放在 `test/` 下按模块命名。
- 新增可选对外能力默认保持关闭（源码与 `cordis.patch.yml` 均为 `false`）。

## 绝对不要提交

隐私是本项目最重要的一条线。提交前请确认：

- 不含真实 QQ 号、群号、联系人备注、`master_uin`、`bot_uin`。
- 不含 `secrets.json`、token、API key、`.env`。
- 不含 `~/.dsh`、NapCat 登录数据、聊天记录、记忆库、日记、日志、媒体文件或收藏表情包。
- 不含自己的本机路径（`C:\Users\你的名字\...`、`D:\你的工作区\...`）。
- 调试用的真实 ID 请替换成 `example`、`10001`、`100001` 这类明显是占位符的值。

`.gitignore` 已覆盖常见情况，但它不是保险——**`git add -A` 之前请先 `git status` 看一眼**。

## 风格

- JavaScript：ESM、无分号、两空格缩进，与现有代码保持一致。
- Python：4 空格缩进，类型标注按现有文件风格。
- 注释写「为什么」，不写「这一行在干什么」。

## 许可证

提交即表示你同意以 [MIT](LICENSE) 许可发布你的贡献。