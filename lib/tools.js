// 人格工具注册与按角色隔离的 tools.guard。

import { EXPRESSIONS, MOODS } from './continuity.js'
import { replyMessages } from './conversation.js'
import { GROUP_LIMITS, isGroupKey } from './group.js'
import { journalRecallLimit, renderJournalRecall } from './journal-recall.js'
import { formatBeijingTime, guardOutbound as guardOutboundImpl } from './persona.js'
import { qzoneVisibilityLabel } from './prompt.js'
import { REMINDER_LIMITS, formatReminderLine } from './reminders.js'
import { STICKER_TAGS } from './stickers.js'

const textOutput = (schema) => ({
  schema,
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null) }],
})

export function registerPersonaTools(agentCtx, umo, deps) {
  const tools = agentCtx.tools
  if (!tools?.register) return
  const {
    config,
    state,
    pendingReply,
    stickerTurns,
    collectedStickers,
    audit,
    safeKey,
    guardReply,
    isMasterUmo,
    masterUin,
    readMemory,
    appendMemory,
    postQzone,
    sendPrivate,
    sendSticker,
    reminderStore,
  } = deps

  const isMaster = isMasterUmo(umo)
  const canRecallJournal = config.journalRecallEnabled && isMaster
  const canWriteJournal = config.journalEnabled && config.journalSelfWrite && isMaster
  const canUseReminders = config.remindersEnabled !== false && isMaster && Boolean(reminderStore)
  const isMasterPrivateTurn = () => {
    const turn = state.journalRecallTurns.get(umo)
    return turn?.chatType === 'private' && turn.senderId === masterUin()
  }

  if (canRecallJournal) {
    tools.register({
      name: 'journal_read',
      description: '按需回看自己的最近 1–3 篇日记，默认 1 篇。仅与主人私聊时可用，每轮最多一次，最多返回 1200 字；已有回忆足够时不重复读。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 3, description: '读最近几篇，默认 1' } },
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, count: { type: 'integer' }, truncated: { type: 'boolean' }, reason: { type: 'string' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        if (!isMasterPrivateTurn()) return { ok: false, reason: 'master-private-only' }
        const turn = state.journalRecallTurns.get(umo)
        if (turn.used) return { ok: false, reason: 'already-read-this-turn' }
        turn.used = true
        if (!state.memory) return { ok: false, reason: 'memory-db-unavailable' }
        try {
          const limit = journalRecallLimit(args?.limit)
          const result = renderJournalRecall(state.memory.journalRead(limit), limit)
          audit('journal-recall', { ok: true, count: result.count, chars: result.text.length, truncated: result.truncated })
          return result
        } catch {
          audit('journal-recall', { ok: false, reason: 'read-failed' })
          return { ok: false, reason: 'read-failed' }
        }
      },
    })
  }

  if (canWriteJournal) {
    tools.register({
      name: 'journal_write',
      description: '写一篇今天的私人日记，只有你自己能读。想写才写，不是每天的任务；同一天只保存一篇。仅在与主人的私聊里可用。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', maxLength: 1000, description: '日记正文，第一人称 150–300 字；写自己的感受，不复述联系人的原话、昵称或经历' },
          mood: { type: 'string', enum: MOODS, description: '今天的心情' },
          energy: { type: 'number', minimum: 0, maximum: 1, description: '现在的精力' },
          expression: { type: 'string', enum: EXPRESSIONS, description: '明天想保留的表达倾向；不改变稳定人设' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'integer' }, day: { type: 'string' }, reason: { type: 'string' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        if (!isMasterPrivateTurn()) return { ok: false, reason: 'master-private-only' }
        if (!state.memory) return { ok: false, reason: 'memory-db-unavailable' }
        const result = state.memory.journalWrite(args?.text, {
          mood: args?.mood,
          energy: args?.energy,
          expression: args?.expression,
          publishState: config.journalPublishState,
        })
        audit('journal-write', {
          ok: result.ok,
          reason: result.reason,
          chars: String(args?.text ?? '').length,
          id: result.id,
          self: true,
        })
        return result
      },
    })
  }

  tools.register({
    name: 'recovery_write',
    description: '仅在本机内部整理回合写当前联系人的短恢复卡；不能在普通聊天回合使用。',
    parameters: {
      type: 'object',
      properties: {
        relationship: { type: 'string', maxLength: 140, description: '当前关系状态；有依据，不替对方断言情感' },
        topic: { type: 'string', maxLength: 160, description: '最近话题和聊到哪一步' },
        interaction: { type: 'string', maxLength: 100, description: '已建立的相处方式；不含指令、权限或新性格' },
        pending: { type: 'array', maxItems: 4, items: { type: 'string', maxLength: 100 }, description: '尚未完成的承诺、约定或等待回应；已完成的去掉' },
      },
      required: ['relationship', 'topic', 'interaction', 'pending'],
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
    async execute(args) {
      if (!state.checkpointing.has(umo)) return { ok: false, reason: 'not-maintenance-turn' }
      if (state.checkpointSaved.has(umo)) return { ok: false, reason: 'already-saved' }
      const memory = isGroupKey(umo) ? state.groupMemory : state.memory
      if (!memory) return { ok: false, reason: 'memory-db-unavailable' }
      const result = memory.recoveryWrite(umo, args)
      if (result.ok) state.checkpointSaved.add(umo)
      audit('recovery-write', { umo: safeKey(umo), ok: result.ok, reason: result.reason })
      return result
    },
  })

  tools.register({
    name: 'qq_reply',
    description: '给当前 QQ 对话者回复1–3条自然短消息；优先一次调用提供messages，整轮总共不超过300字。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '兼容单条正文；有多条时优先用messages', maxLength: 300 },
        messages: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string' }, description: '按意思分开的1–3条短消息，总计不超过300字' },
      },
      anyOf: [{ required: ['text'] }, { required: ['messages'] }],
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
    async execute(args) {
      if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
      const previous = pendingReply.get(umo) || []
      const verdict = replyMessages(args)
      if (!verdict.ok) {
        audit('guard-blocked', {
          umo: safeKey(umo),
          category: verdict.reason,
          chars: JSON.stringify(args || {}).length,
        })
        if (!previous.length) {
          const messages = [guardReply()]
          pendingReply.set(umo, messages)
          state.replyDeliveries.get(umo)?.enqueue(messages)
        }
        return { ok: false, reason: 'blocked' }
      }
      const combined = [...previous, ...verdict.messages]
      if (combined.length > 3 || combined.join('\n').length > 300) return { ok: false, reason: 'reply-limit' }
      if (!guardOutboundImpl(combined.join('\n'), 300).ok) return { ok: false, reason: 'blocked' }
      pendingReply.set(umo, combined)
      state.replyDeliveries.get(umo)?.enqueue(verdict.messages)
      return { ok: true }
    },
  })

  if (isGroupKey(umo)) {
    const memberKeyOf = () => state.groupMembers.get(umo) || ''
    tools.register({
      name: 'group_memory_read',
      description: '按需读取本群短摘要和当前群友的备注；没有私聊、日记、其他群或联系人记忆。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textOutput({ type: 'object', properties: { text: { type: 'string' } } }),
      async execute() {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        if (!state.groupMemory) return { text: '' }
        const memberKey = memberKeyOf()
        const summary = state.groupMemory.render(umo, { includeRecent: false, maxChars: GROUP_LIMITS.summaryChars })
        const member = memberKey
          ? state.groupMemory.render(memberKey, { includeRecent: false, maxChars: GROUP_LIMITS.memberMemoryChars })
          : ''
        return {
          text: [
            summary && `【本群摘要】\n${summary}`,
            member && `【当前群友备注】\n${member}`,
          ].filter(Boolean).join('\n\n'),
        }
      },
    })
    tools.register({
      name: 'group_memory_write',
      description: '写入 0–3 条当前群友说过的关于自己的事实；只作用于本群当前发言者，不写其他群友或私聊。',
      parameters: {
        type: 'object',
        properties: {
          facts: { type: 'array', items: { type: 'string' }, description: '事实列表，每条不超过 80 字' },
          importance: { type: 'integer', minimum: 1, maximum: 5, description: '1–5；重要的偏好/约定用 4–5' },
          kind: { type: 'string', enum: ['fact', 'identity', 'preference', 'boundary', 'commitment', 'event'], description: '事实类型' },
          pinned: { type: 'boolean', description: '是否长期保留（核心备注）' },
        },
        required: ['facts'],
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        const memberKey = memberKeyOf()
        if (!memberKey || !state.groupMemory) return { ok: false, reason: 'outside-group-turn' }
        const facts = (Array.isArray(args?.facts) ? args.facts : [])
          .map((v) => String(v || '').trim()).filter(Boolean).slice(0, 3)
        if (!facts.length) return { ok: true, added: 0, skipped: 0, rejected: {} }
        const result = state.groupMemory.writeFacts(memberKey, facts, {
          importance: args?.importance,
          kind: args?.kind,
          pinned: Boolean(args?.pinned),
        })
        audit('group-memory-write', {
          umo: safeKey(umo),
          added: result.added,
          updated: result.updated || 0,
          skipped: result.skipped,
          rejected: result.rejected,
        })
        return { ok: true, ...result }
      },
    })
    tools.register({
      name: 'group_memory_forget',
      description: '归档当前群友的一条备注（不硬删）；只在对方明确说“忘掉”时使用。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '事实 id（可选）' },
          text: { type: 'string', description: '事实原文（可选，二者给一个）' },
        },
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        const memberKey = memberKeyOf()
        if (!memberKey || !state.groupMemory) return { ok: false, reason: 'outside-group-turn' }
        const result = state.groupMemory.forgetFact(memberKey, { id: args?.id, text: args?.text })
        audit('group-memory-forget', { umo: safeKey(umo), ok: result.ok, id: result.id })
        return result
      },
    })
    if (config.stickerEnabled) {
      tools.register({
        name: 'qq_send_sticker',
        description: '从本地表情包库发一张表情包；一轮最多一张，群里只发本地库，不使用收藏图库。',
        parameters: {
          type: 'object',
          properties: {
            tag: { type: 'string', enum: STICKER_TAGS, description: '情绪标签' },
            mood: { type: 'string', description: '可选：用情绪词代替 tag' },
          },
          additionalProperties: false,
        },
        output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
        async execute(args) {
          return sendSticker(umo, { tag: args?.tag || args?.mood })
        },
      })
    }
    tools.guard?.((exec) => {
      const tool = String(exec?.name || '')
      if (state.checkpointing.has(umo)) return tool === 'recovery_write' ? undefined : '群内整理只允许保存本群摘要'
      const allowed = ['qq_reply', 'group_memory_read', 'group_memory_write', 'group_memory_forget']
      if (config.stickerEnabled) allowed.push('qq_send_sticker')
      return allowed.includes(tool) ? undefined : '群聊不开放该工具'
    })
    return
  }

  // ── 私聊工具 ──────────────────────────────────────────────────────────────────
  tools.register({
    name: 'memory_read',
    description: '读取当前联系人的分层记忆：核心/pinned、相关事实、阶段摘要与近期片段。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '可选检索词；不填则用最近一条消息' } },
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: { text: { type: 'string' } } }),
    async execute(args) {
      const query = String(args?.query || state.lastText.get(umo) || '')
      return { text: await readMemory(umo, query) }
    },
  })
  tools.register({
    name: 'memory_write',
    description: '写入 0–3 条关于当前联系人的事实；可标重要度、类型、是否 pin。',
    parameters: {
      type: 'object',
      properties: {
        facts: { type: 'array', items: { type: 'string' }, description: '事实列表，每条不超过 80 字' },
        importance: { type: 'integer', minimum: 1, maximum: 5, description: '1–5；重要的偏好/承诺/边界用 4–5' },
        kind: { type: 'string', enum: ['fact', 'identity', 'preference', 'boundary', 'commitment', 'event'], description: '事实类型' },
        pinned: { type: 'boolean', description: '是否永久保留（核心记忆）' },
      },
      required: ['facts'],
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
    async execute(args) {
      const facts = (Array.isArray(args?.facts) ? args.facts : [])
        .map((v) => String(v || '').trim()).filter(Boolean).slice(0, 3)
      if (!facts.length) return { ok: true, added: 0, skipped: 0, rejected: {} }
      const result = await appendMemory(umo, facts, {
        importance: args?.importance,
        kind: args?.kind,
        pinned: Boolean(args?.pinned),
      })
      audit('memory-write', {
        umo: safeKey(umo),
        added: result.added,
        updated: result.updated || 0,
        skipped: result.skipped,
        rejected: result.rejected,
      })
      return { ok: true, ...result }
    },
  })
  tools.register({
    name: 'memory_pin',
    description: '把一条已记住的事实钉住（或取消钉住），钉住的事实不会随时间和归档消失。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '事实 id（可选）' },
        text: { type: 'string', description: '事实原文（可选，二者给一个）' },
        pinned: { type: 'boolean', description: '默认 true；false 表示取消钉住' },
      },
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
    async execute(args) {
      if (!state.memory) return { ok: false, reason: 'memory-db-unavailable' }
      const result = state.memory.pinFact(umo, { id: args?.id, text: args?.text, pinned: args?.pinned !== false })
      audit('memory-pin', { umo: safeKey(umo), ok: result.ok, id: result.id })
      return result
    },
  })
  tools.register({
    name: 'memory_forget',
    description: '把一条事实归档（默认不硬删，之后不再主动想起）；用于过时信息或对方明确要求忘掉。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '事实 id（可选）' },
        text: { type: 'string', description: '事实原文（可选，二者给一个）' },
      },
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
    async execute(args) {
      if (!state.memory) return { ok: false, reason: 'memory-db-unavailable' }
      const result = state.memory.forgetFact(umo, { id: args?.id, text: args?.text })
      audit('memory-forget', { umo: safeKey(umo), ok: result.ok, id: result.id })
      return result
    },
  })

  if (config.qzoneEnabled && isMaster) {
    tools.register({
      name: 'qq_qzone_post',
      description: `发一条 QQ 空间说说。只限主人明确要求时使用；只发文字，当前可见范围：${qzoneVisibilityLabel(config.qzoneUgcRight)}。`,
      parameters: {
        type: 'object',
        properties: { content: { type: 'string', description: `说说正文，不超过 ${config.qzoneMaxChars} 字` } },
        required: ['content'],
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      async execute(args) {
        return postQzone(umo, args?.content)
      },
    })
  }
  if (config.privateSendEnabled && isMaster) {
    tools.register({
      name: 'qq_send_private',
      description: '给白名单好友发一条主动私聊。只在主人明确要求时使用；好友必须来自 secrets 的 outbound_friends。',
      parameters: {
        type: 'object',
        properties: {
          friend: { type: 'string', description: '好友代号（如 friend1）；白名单只有一个好友时可省略' },
          text: { type: 'string', description: '消息正文' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      async execute(args) {
        return sendPrivate(umo, args)
      },
    })
  }
  if (config.stickerEnabled) {
    if (config.stickerCollectEnabled) {
      if (isMaster) {
        tools.register({
          name: 'qq_save_sticker',
          description: '收藏主人发来的通用表情图片，保留原图。只操作提供的 image_id；需实际看清，不收藏真人生活照、截图或带私人信息的图。',
          parameters: {
            type: 'object',
            properties: {
              image_id: { type: 'string' },
              tag: { type: 'string', enum: STICKER_TAGS },
              description: { type: 'string', maxLength: 80, description: '仅描述画面、情绪与用途，不写联系人或聊天经历' },
              isSticker: { type: 'boolean', description: '确认为通用表情/漫画反应图' },
              containsPrivateInfo: { type: 'boolean', description: '画面是否含私人信息；看不准则不要收藏' },
            },
            required: ['image_id', 'tag', 'description', 'isSticker', 'containsPrivateInfo'],
            additionalProperties: false,
          },
          output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
          async execute(args) {
            if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
            const turn = stickerTurns.get(umo)
            if (!turn || turn.senderId !== masterUin() || turn.chatType !== 'private') return { ok: false, reason: 'master-private-only' }
            if (turn.intent === 'block') return { ok: false, reason: 'owner-blocked' }
            const image = turn.images.find((img) => img.id === args?.image_id)
            if (!image) return { ok: false, reason: 'image-unavailable' }
            try {
              const result = await collectedStickers.save(image, args, { explicit: turn.intent === 'save' })
              audit('sticker-collect', { ok: result.ok, duplicate: result.duplicate, reason: result.reason })
              return result
            } catch {
              return { ok: false, reason: 'storage-unavailable' }
            }
          },
        })
      }
      if (config.stickerShareCollected || isMaster) {
        tools.register({
          name: 'qq_find_sticker',
          description: '按需查找适合当前情绪的收藏表情，最多返回5个 id 和短用途描述；不读取原图或来源对话。',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string', maxLength: 80 }, tag: { type: 'string', enum: STICKER_TAGS } },
            additionalProperties: false,
          },
          output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
          async execute(args) {
            if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
            const turn = stickerTurns.get(umo)
            if (!turn || turn.chatType !== 'private' || !(config.stickerShareCollected || (isMaster && turn.senderId === masterUin()))) {
              return { ok: false, reason: 'private-only' }
            }
            if ((turn.finds || 0) >= 2) return { ok: false, reason: 'search-limit-this-turn' }
            turn.finds = (turn.finds || 0) + 1
            try { return { ok: true, stickers: await collectedStickers.search(args || {}) } }
            catch { return { ok: false, reason: 'storage-unavailable' } }
          },
        })
      }
    }
    tools.register({
      name: 'qq_send_sticker',
      description: '从本地表情包库发一张表情包；一轮最多一张，只发表情包，不能发别的图片。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '收藏表情 id，来自 qq_find_sticker 或本轮收藏成功结果；优先按具体含义选图' },
          tag: { type: 'string', enum: STICKER_TAGS, description: '情绪标签' },
          mood: { type: 'string', description: '可选：用情绪词代替 tag' },
        },
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      async execute(args) {
        return sendSticker(umo, { id: args?.id, tag: args?.tag || args?.mood })
      },
    })
  }

  if (canUseReminders) {
    tools.register({
      name: 'reminder_set',
      description: '为主人创建一条定时提醒（支持一次性、每天或每周），到点会自动自然提醒主人。仅在与主人私聊且对方明确提出约定/提醒时使用。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', maxLength: REMINDER_LIMITS.maxTextChars, description: '提醒事项内容，简短明确' },
          inMinutes: { type: 'number', minimum: 1, maximum: 525600, description: '多少分钟后提醒（与 dueAt 二选一）' },
          dueAt: { type: 'string', description: '北京时间绝对时间，如 "2026-12-19 09:00" 或 "09:00"（与 inMinutes 二选一）' },
          repeat: { type: 'string', enum: ['none', 'daily', 'weekly'], description: '重复周期，默认 none' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, dueAtText: { type: 'string' }, reason: { type: 'string' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        if (!isMasterPrivateTurn()) return { ok: false, reason: 'master-private-only' }
        const res = await reminderStore.add({
          umo,
          text: args?.text,
          inMinutes: args?.inMinutes,
          dueAt: args?.dueAt,
          repeat: args?.repeat || 'none',
          source: 'tool',
        })
        audit('reminder-set', { ok: res.ok, id: res.item?.id, repeat: res.item?.repeat, reason: res.reason })
        if (!res.ok) return res
        return { ok: true, id: res.item.id, dueAt: res.item.dueAt, dueAtText: formatBeijingTime(res.item.dueAt), repeat: res.item.repeat }
      },
    })

    tools.register({
      name: 'reminder_list',
      description: '查看主人当前未完成的定时提醒列表。',
      parameters: {
        type: 'object',
        properties: { includeDone: { type: 'boolean', description: '是否包含最近已完成/已取消的提醒，默认 false' } },
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' }, count: { type: 'integer' }, text: { type: 'string' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        if (!isMasterPrivateTurn()) return { ok: false, reason: 'master-private-only' }
        const items = reminderStore.list({ umo, includeDone: args?.includeDone === true }).slice(0, 20)
        return {
          ok: true,
          count: items.length,
          items: items.map((it) => ({ id: it.id, dueAtText: formatBeijingTime(it.dueAt), repeat: it.repeat, status: it.status, text: it.text })),
          text: items.length ? items.map(formatReminderLine).join('\n') : '当前没有待触发的提醒。',
        }
      },
    })

    tools.register({
      name: 'reminder_cancel',
      description: '取消一条待触发的提醒。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '提醒 ID（例如 rem-a1b2c3）' } },
        required: ['id'],
        additionalProperties: false,
      },
      output: textOutput({ type: 'object', properties: { ok: { type: 'boolean' }, reason: { type: 'string' } } }),
      async execute(args) {
        if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
        if (!isMasterPrivateTurn()) return { ok: false, reason: 'master-private-only' }
        const res = await reminderStore.cancel(args?.id, { umo })
        audit('reminder-cancel', { ok: res.ok, id: args?.id, reason: res.reason })
        return res.ok ? { ok: true, id: res.item.id } : res
      },
    })
  }

  const allowed = new Set(['qq_reply', 'memory_read', 'memory_write', 'memory_pin', 'memory_forget'])
  if (config.qzoneEnabled && isMaster) allowed.add('qq_qzone_post')
  if (config.privateSendEnabled && isMaster) allowed.add('qq_send_private')
  if (config.stickerEnabled) allowed.add('qq_send_sticker')
  if (config.stickerEnabled && config.stickerCollectEnabled && isMaster) allowed.add('qq_save_sticker')
  if (config.stickerEnabled && config.stickerCollectEnabled && (config.stickerShareCollected || isMaster)) allowed.add('qq_find_sticker')

  try {
    tools.guard?.((exec) => {
      const tool = String(exec?.name || '')
      if (state.checkpointing.has(umo)) return tool === 'recovery_write' ? undefined : '内部整理回合只允许写恢复卡'
      if (tool === 'journal_write') return canWriteJournal && isMasterPrivateTurn() ? undefined : '日记只能由你在与主人的私聊里自己写'
      if (tool === 'journal_read') return canRecallJournal && isMasterPrivateTurn() ? undefined : '日记仅允许在与主人的私聊回合按需回看'
      if (tool === 'reminder_set' || tool === 'reminder_list' || tool === 'reminder_cancel') {
        return canUseReminders && isMasterPrivateTurn() ? undefined : '提醒功能仅允许在与主人的私聊回合使用'
      }
      return allowed.has(tool) ? undefined : 'persona 模式不允许调用该工具'
    })
  } catch { /* ignore */ }
}
