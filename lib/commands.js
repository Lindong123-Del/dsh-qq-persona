// 主人控制面（P3）：仅在主人私聊且匹配前缀命令时由传输层直接拦截执行。
// 不进入人格对话历史，不污染记忆，不响应群聊或普通联系人。

import { formatReminderLine } from './reminders.js'

const KNOWN_COMMANDS = new Set(['status', 'stop', 'panic', 'resume', 'model', 'compact', 'remind', 'help'])
const MODEL_SCOPES = new Set(['all', 'private', 'group', 'proactive', 'compact'])

/**
 * 解析前缀控制命令（支持半角 ! 与全角 ！）。
 * 非已知命令返回 null，按普通聊天处理，避免误伤 "!?" 等口语感叹号。
 */
export function parseMasterCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('!') && !trimmed.startsWith('！')) return null
  const body = trimmed.slice(1).trim()
  if (!body) return null
  const parts = body.split(/\s+/)
  const name = parts[0].toLowerCase()
  if (!KNOWN_COMMANDS.has(name)) return null
  return { name, args: parts.slice(1) }
}

/**
 * 解析 "provider/model" 规格。
 */
export function parseModelSpec(raw) {
  const value = String(raw || '').trim()
  const idx = value.indexOf('/')
  if (idx <= 0 || idx === value.length - 1) return null
  const provider = value.slice(0, idx).trim()
  const model = value.slice(idx + 1).trim()
  if (!provider || !model || /\s/.test(provider) || /\s/.test(model)) return null
  return { provider, model }
}

export function formatModelSpec(spec) {
  return spec?.provider && spec?.model ? `${spec.provider}/${spec.model}` : '(继承主模型)'
}

/**
 * 执行主人控制命令，返回给主人的简洁状态文本。
 */
export async function executeMasterCommand(parsed, {
  umo,
  getStatusSnapshot,
  stopActive,
  setPanic,
  getModels,
  setModelOverride,
  resetModelOverrides,
  compactMaster,
  manageReminders,
}) {
  const { name, args } = parsed
  if (name === 'help') {
    return [
      '可用控制指令（仅主人私聊生效，不入聊天记忆）：',
      '!status — 查看连接、模型、压缩与记忆状态',
      '!stop — 中止当前正在生成的回复与维护',
      '!panic — 全局急停（暂停所有回复、群聊、戳一戳、提醒与主动聊天）',
      '!resume — 解除急停',
      '!model [private|group|proactive|compact|all] [provider/model|reset] — 查看或切换模型',
      '!compact — 立即整理并压缩当前主人会话上下文',
      '!remind [list|del <id>|clear] — 查看或删除待触发提醒',
    ].join('\n')
  }

  if (name === 'status') {
    const snap = await getStatusSnapshot(umo)
    const models = getModels()
    const lines = [
      `状态：${snap.panic ? '已急停 (PANIC)' : '运行中'}`,
      `OneBot WS：${snap.wsConnected ? '已连接' : '未连接'} ｜ QQ：${snap.qqOnline === true ? '在线' : (snap.qqOnline === false ? '离线' : '未知')}`,
      `主模型：${formatModelSpec(models.private)}`,
      `覆盖：群=${formatModelSpec(models.group)}｜主动=${formatModelSpec(models.proactive)}｜整理=${formatModelSpec(models.compact)}`,
      `主会话：已聊 ${snap.totalTurns} 轮 / 距上次压缩 ${snap.turnsSinceCompact} 轮${snap.usedTokens != null ? ` / ${snap.usedTokens} tokens` : ''}`,
      `压缩状态：${snap.compactStatus} ｜ 记忆库：私聊=${snap.memoryReady ? 'OK' : '未就绪'} 群=${snap.groupMemoryReady ? 'OK' : '关闭/未就绪'}`,
    ]
    return lines.join('\n')
  }

  if (name === 'stop') {
    const stopped = await stopActive()
    return stopped ? `已中止 ${stopped} 个进行中的回合/维护任务。` : '当前没有进行中的回复或维护任务。'
  }

  if (name === 'panic') {
    await setPanic(true)
    const stopped = await stopActive()
    return `已进入全局急停（中止了 ${stopped} 个任务）。所有私聊、群聊、戳一戳与主动开聊均已暂停，发送 !resume 恢复。`
  }

  if (name === 'resume') {
    await setPanic(false)
    return '已解除急停，恢复正常对话与服务。'
  }

  if (name === 'model') {
    if (!args.length) {
      const models = getModels()
      return [
        `当前模型配置：`,
        `- 主模型(private)：${formatModelSpec(models.private)}`,
        `- 群聊(group)：${formatModelSpec(models.group)}`,
        `- 主动判断(proactive)：${formatModelSpec(models.proactive)}`,
        `- 整理(compact)：${formatModelSpec(models.compact)}`,
        '用法：!model provider/model 或 !model group provider/model 或 !model reset',
      ].join('\n')
    }
    if (args[0].toLowerCase() === 'reset') {
      await resetModelOverrides(args[1]?.toLowerCase() || 'all')
      return '已恢复默认配置模型（下一轮生效）。'
    }
    let scope = 'private'
    let rawSpec = args[0]
    if (MODEL_SCOPES.has(args[0].toLowerCase())) {
      scope = args[0].toLowerCase()
      rawSpec = args[1] || ''
    }
    if (rawSpec.toLowerCase() === 'reset') {
      await resetModelOverrides(scope)
      return `已恢复 ${scope} 默认模型（下一轮生效）。`
    }
    const spec = parseModelSpec(rawSpec)
    if (!spec) return '格式无效，请使用 provider/model，例如：!model deepseek/deepseek-chat'
    await setModelOverride(scope, spec)
    return `已切换 ${scope} 模型为 ${spec.provider}/${spec.model}（下一轮生效）。`
  }

  if (name === 'compact') {
    const res = await compactMaster(umo)
    if (!res?.ok) return `本次上下文整理未完成：${res?.reason || 'unknown'}（已保留当前会话历史）。`
    const tokens = res.beforeTokens != null && res.afterTokens != null
      ? `（${res.beforeTokens} → ${res.afterTokens} tokens）`
      : ''
    return `当前会话已完成恢复卡保存与原生压缩${tokens}。`
  }

  if (name === 'remind') {
    if (!manageReminders) return '提醒模块未启用。'
    const sub = String(args[0] || 'list').toLowerCase()
    if (sub === 'list') {
      const items = await manageReminders.list(umo)
      if (!items.length) return '当前没有待触发的提醒。'
      return ['当前待触发提醒：', ...items.map(formatReminderLine)].join('\n')
    }
    if (sub === 'del' || sub === 'cancel' || sub === 'rm') {
      const id = args[1]
      if (!id) return '用法：!remind del <提醒ID>'
      const res = await manageReminders.cancel(umo, id)
      return res?.ok ? `已取消提醒 ${id}。` : `取消失败：${res?.reason || 'not-found'}`
    }
    if (sub === 'clear') {
      const res = await manageReminders.clear(umo)
      return `已清空 ${res?.count || 0} 条待触发提醒。`
    }
    return '用法：!remind [list | del <id> | clear]'
  }

  return '未识别的控制指令。'
}
