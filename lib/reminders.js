// 主人私聊自然语言约定与轻提醒模块（零外部依赖）。
//
// 设计原则：
//   - 仅限主人私聊（按 umo 绑定，不跨联系人、不进群聊）；
//   - 支持一次性（none）与简单周期（daily / weekly），统一按北京时间（UTC+8，无夏令时）解释无时区时间；
//   - 到点时优先走轻量无工具 LLM 按人设自然开口，失败/超时/拦截时自动降级直发原文；
//   - 受 !panic 急停约束；但用户主动设定的提醒会穿透 proactive 静默时段。

import { randomBytes, randomUUID } from 'node:crypto'
import { replyMessages } from './conversation.js'
import { formatBeijingTime, guardOutbound } from './persona.js'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
const BJ_OFFSET_MS = 8 * HOUR_MS

export const REMINDER_LIMITS = {
  maxPending: 30,
  maxTextChars: 140,
  maxAheadDays: 365,
  staleWindowMs: 6 * HOUR_MS,
  keepFinished: 40,
}

export const REMINDER_REPEATS = new Set(['none', 'daily', 'weekly'])

export function normalizeRepeat(raw) {
  const value = String(raw || 'none').trim().toLowerCase()
  return REMINDER_REPEATS.has(value) ? value : null
}

/**
 * 解析提醒触发时间（UTC 毫秒时间戳）。
 * 支持：
 *   - inMinutes: 1 ~ 525600（相对当前时间）
 *   - dueAt: 时间戳 ms / ISO 8601（带时区）/ "YYYY-MM-DD HH:mm[:ss]"（按 UTC+8）/ "HH:mm"（按 UTC+8，已过则顺延至明天）
 */
export function parseReminderTime({ dueAt, inMinutes } = {}, now = Date.now()) {
  if (inMinutes != null && inMinutes !== '') {
    const mins = Number(inMinutes)
    if (!Number.isFinite(mins) || mins < 1 || mins > REMINDER_LIMITS.maxAheadDays * 1440) {
      return { ok: false, reason: 'invalid-minutes' }
    }
    return { ok: true, dueAt: Math.round(now + mins * MINUTE_MS) }
  }
  if (dueAt == null || dueAt === '') {
    return { ok: false, reason: 'missing-time' }
  }
  if (typeof dueAt === 'number' && Number.isFinite(dueAt)) {
    return validateFutureTime(Math.round(dueAt), now)
  }
  const raw = String(dueAt).trim()
  if (/^\d{13}$/.test(raw)) {
    return validateFutureTime(Number(raw), now)
  }
  // 纯 "HH:mm" 或 "HH:mm:ss"：按北京时间当天，已过则顺延一天
  const hm = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (hm) {
    const hh = Number(hm[1])
    const mm = Number(hm[2])
    const ss = Number(hm[3] || 0)
    if (hh > 23 || mm > 59 || ss > 59) return { ok: false, reason: 'invalid-time' }
    const bjNow = new Date(now + BJ_OFFSET_MS)
    const y = bjNow.getUTCFullYear()
    const m = bjNow.getUTCMonth()
    const d = bjNow.getUTCDate()
    let target = Date.UTC(y, m, d, hh, mm, ss) - BJ_OFFSET_MS
    if (target <= now + 5_000) target += DAY_MS
    return validateFutureTime(target, now)
  }
  // "YYYY-MM-DD HH:mm[:ss]" 或 "YYYY-MM-DDTHH:mm[:ss]"（无时区后缀时按北京时间 UTC+8）
  const localMatch = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (localMatch) {
    const y = Number(localMatch[1])
    const mo = Number(localMatch[2])
    const d = Number(localMatch[3])
    const hh = Number(localMatch[4])
    const mm = Number(localMatch[5])
    const ss = Number(localMatch[6] || 0)
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) {
      return { ok: false, reason: 'invalid-time' }
    }
    const check = new Date(Date.UTC(y, mo - 1, d, hh, mm, ss))
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      return { ok: false, reason: 'invalid-time' }
    }
    const target = check.getTime() - BJ_OFFSET_MS
    return validateFutureTime(target, now)
  }
  // 带显式时区的 ISO 字符串
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return { ok: false, reason: 'invalid-time' }
  return validateFutureTime(parsed, now)
}

function validateFutureTime(target, now) {
  if (!Number.isFinite(target)) return { ok: false, reason: 'invalid-time' }
  if (target < now - 30_000) return { ok: false, reason: 'time-in-past' }
  if (target > now + REMINDER_LIMITS.maxAheadDays * DAY_MS) return { ok: false, reason: 'time-too-far' }
  return { ok: true, dueAt: Math.max(now + 1000, Math.round(target)) }
}

export function nextRepeatDueAt(dueAt, repeat, now = Date.now()) {
  const step = repeat === 'daily' ? DAY_MS : (repeat === 'weekly' ? WEEK_MS : 0)
  if (!step) return null
  let next = Number(dueAt) + step
  while (next <= now) next += step
  return next
}

export function formatReminderLine(item) {
  const repeatLabel = item.repeat === 'daily' ? ' [每天]' : (item.repeat === 'weekly' ? ' [每周]' : '')
  const statusLabel = item.status === 'pending' ? '' : ` (${item.status})`
  return `- ${item.id} | ${formatBeijingTime(item.dueAt)}${repeatLabel}${statusLabel} | ${item.text}`
}

export function parseReminderReply(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
  try {
    const parsed = JSON.parse(cleaned)
    if (Array.isArray(parsed?.messages) && parsed.messages.length >= 1 && parsed.messages.length <= 2) {
      const checked = replyMessages({ messages: parsed.messages })
      if (checked.ok && checked.messages.length) return checked
    }
  } catch { /* fall through to plain text check */ }
  const plain = cleaned.replace(/^["“]|["”]$/g, '').trim()
  if (!plain || plain.length > 260) return { ok: false, reason: 'invalid-reply' }
  const guarded = guardOutbound(plain, 260)
  if (!guarded.ok) return { ok: false, reason: guarded.reason || 'guarded' }
  return { ok: true, messages: [guarded.text] }
}

/**
 * 轻量无工具 LLM 调用：按当前人设和心情自然地说出这条提醒。
 */
export async function composeReminderMessage(llm, { provider, model, card, state, reminder, address, now = Date.now(), signal }) {
  const system = `你延续以下角色，现在到了之前和${address}约好的提醒时间，请自然地提醒对方。\n`
    + `${String(card || '').slice(0, 2000)}\n`
    + '要求：语气自然贴合人设，简短清晰，必须包含提醒事项本身，不虚构其他经历或承诺，不要求对方必须回复。'
    + '只返回 JSON：{"messages":["一条简短自然的提醒"]}（最多 2 条，总计不超过 180 字）。不要输出解释或推理。'
  const userText = `当前北京时间：${formatBeijingTime(now)}\n当前状态：${JSON.stringify(state || {})}\n`
    + `<reminder>\n事项：${reminder.text}\n重复：${reminder.repeat || 'none'}\n</reminder>`
  const messages = [
    { id: randomUUID(), role: 'system', content: [{ type: 'text', text: system }], source: { kind: 'system-prompt' } },
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } },
  ]
  const blocks = new Map()
  let finish
  let size = 0
  for await (const chunk of llm.stream({ provider, model, messages, tools: [], maxTokens: 512, signal })) {
    signal?.throwIfAborted?.()
    if (chunk.type === 'text-delta') {
      const prev = blocks.get(chunk.index) || ''
      blocks.set(chunk.index, prev + chunk.text)
      size += chunk.text.length
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      size += Math.max(0, chunk.block.text.length - (blocks.get(chunk.index)?.length || 0))
      blocks.set(chunk.index, chunk.block.text)
    } else if (chunk.type === 'finish') {
      finish = chunk.reason
    }
    if (size > 4000) throw new Error('reminder-reply-too-long')
  }
  if (finish?.kind !== 'stop') return { ok: false, reason: 'model-incomplete' }
  return parseReminderReply([...blocks.values()].join(''))
}

export class ReminderStore {
  constructor({ stored = {}, save = async () => {}, now = Date.now } = {}) {
    this.save = save
    this.now = now
    this.items = Array.isArray(stored?.items)
      ? stored.items.filter((it) => it && typeof it.id === 'string' && typeof it.text === 'string' && Number.isFinite(it.dueAt))
      : []
    this.writes = Promise.resolve()
  }

  _persist() {
    const snapshot = { version: 1, items: structuredClone(this.items) }
    this.writes = this.writes.catch(() => {}).then(() => this.save(snapshot))
    return this.writes
  }

  _pruneFinished() {
    const pending = this.items.filter((it) => it.status === 'pending')
    const finished = this.items
      .filter((it) => it.status !== 'pending')
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
      .slice(0, REMINDER_LIMITS.keepFinished)
    this.items = [...pending, ...finished]
  }

  list({ umo = '', includeDone = false } = {}) {
    return this.items
      .filter((it) => (!umo || it.umo === umo) && (includeDone || it.status === 'pending'))
      .sort((a, b) => {
        if (a.status === 'pending' && b.status !== 'pending') return -1
        if (a.status !== 'pending' && b.status === 'pending') return 1
        return a.status === 'pending' ? a.dueAt - b.dueAt : (b.updatedAt || b.dueAt) - (a.updatedAt || a.dueAt)
      })
      .map((it) => ({ ...it }))
  }

  async add({ umo, text, dueAt, inMinutes, repeat = 'none', source = 'tool' } = {}) {
    if (!umo) return { ok: false, reason: 'missing-umo' }
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim()
    if (!cleanText) return { ok: false, reason: 'empty-text' }
    if (cleanText.length > REMINDER_LIMITS.maxTextChars) return { ok: false, reason: 'text-too-long' }
    const guarded = guardOutbound(cleanText, REMINDER_LIMITS.maxTextChars)
    if (!guarded.ok) return { ok: false, reason: guarded.reason || 'text-rejected' }

    const normRepeat = normalizeRepeat(repeat)
    if (!normRepeat) return { ok: false, reason: 'invalid-repeat' }

    const pendingCount = this.items.filter((it) => it.status === 'pending').length
    if (pendingCount >= REMINDER_LIMITS.maxPending) return { ok: false, reason: 'too-many-reminders' }

    const now = this.now()
    const parsed = parseReminderTime({ dueAt, inMinutes }, now)
    if (!parsed.ok) return { ok: false, reason: parsed.reason }

    const id = `rem-${randomBytes(3).toString('hex')}`
    const item = {
      id,
      umo,
      text: guarded.text,
      dueAt: parsed.dueAt,
      repeat: normRepeat,
      status: 'pending',
      source,
      createdAt: now,
      updatedAt: now,
      lastTriggeredAt: null,
      triggerCount: 0,
    }
    this.items.push(item)
    await this._persist()
    return { ok: true, item: { ...item } }
  }

  async cancel(id, { umo = '' } = {}) {
    const targetId = String(id || '').trim()
    if (!targetId) return { ok: false, reason: 'missing-id' }
    const item = this.items.find((it) => it.id === targetId && (!umo || it.umo === umo))
    if (!item) return { ok: false, reason: 'not-found' }
    if (item.status !== 'pending') return { ok: false, reason: 'already-finished' }
    item.status = 'cancelled'
    item.updatedAt = this.now()
    this._pruneFinished()
    await this._persist()
    return { ok: true, item: { ...item } }
  }

  async clearPending({ umo = '' } = {}) {
    const now = this.now()
    let count = 0
    for (const item of this.items) {
      if (item.status === 'pending' && (!umo || item.umo === umo)) {
        item.status = 'cancelled'
        item.updatedAt = now
        count += 1
      }
    }
    if (count) {
      this._pruneFinished()
      await this._persist()
    }
    return { ok: true, count }
  }

  async markTriggered(id, { now = this.now(), missed = false } = {}) {
    const item = this.items.find((it) => it.id === id)
    if (!item || item.status !== 'pending') return null
    item.updatedAt = now
    if (!missed) {
      item.lastTriggeredAt = now
      item.triggerCount = Number(item.triggerCount || 0) + 1
    } else {
      item.missed = true
    }
    if (item.repeat === 'daily' || item.repeat === 'weekly') {
      item.dueAt = nextRepeatDueAt(item.dueAt, item.repeat, now)
    } else {
      item.status = 'done'
    }
    this._pruneFinished()
    await this._persist()
    return { ...item }
  }
}

export class ReminderScheduler {
  constructor({
    store,
    isMaster,
    isBusy = () => false,
    isPanic = () => false,
    ready = async () => true,
    withContact = (_umo, run) => run(),
    compose = null,
    deliver,
    record = async () => {},
    pause = async () => {},
    audit = () => {},
    now = Date.now,
    staleWindowMs = REMINDER_LIMITS.staleWindowMs,
  }) {
    Object.assign(this, {
      store,
      isMaster,
      isBusy,
      isPanic,
      ready,
      withContact,
      compose,
      deliver,
      record,
      pause,
      audit,
      now,
      staleWindowMs,
    })
    this.running = false
    this.stopped = false
    this.controller = null
  }

  stop() {
    this.stopped = true
    this.controller?.abort()
  }

  async tick() {
    if (this.stopped || this.running || this.isPanic()) return { triggered: 0, skipped: 0 }
    this.running = true
    let triggered = 0
    let skipped = 0
    try {
      const now = this.now()
      const due = this.store.list({ includeDone: false })
        .filter((it) => it.dueAt <= now && this.isMaster(it.umo))
      if (!due.length) return { triggered: 0, skipped: 0 }

      for (const item of due) {
        if (this.stopped || this.isPanic()) break
        // 超过 staleWindowMs 的过旧提醒不再补发轰炸，直接归档或顺延周期
        if (now - item.dueAt > this.staleWindowMs) {
          await this.store.markTriggered(item.id, { now, missed: true })
          this.audit('reminder-missed', { id: item.id, repeat: item.repeat })
          skipped += 1
          continue
        }
        if (this.isBusy(item.umo)) {
          skipped += 1
          continue
        }
        if (!await this.ready()) break

        const sent = await this.withContact(item.umo, async () => {
          if (this.stopped || this.isPanic()) return false
          // 先落盘状态或避免并发重复触发：此处在 contact 队列内串行，发送前再次核对仍为 pending
          const current = this.store.list({ umo: item.umo, includeDone: false }).find((r) => r.id === item.id)
          if (!current || current.dueAt > this.now()) return false

          this.controller = new AbortController()
          let messages = null
          if (typeof this.compose === 'function') {
            try {
              const res = await this.compose(current, this.now(), this.controller.signal)
              if (res?.ok && Array.isArray(res.messages) && res.messages.length) {
                messages = res.messages
              }
            } catch { /* fall back to direct text */ }
          }
          if (!messages) {
            const fallback = guardOutbound(`提醒一下：${current.text}`, 260)
            messages = [fallback.ok ? fallback.text : '到了之前约好的提醒时间啦。']
          }

          // 先推进/完成提醒并持久化，确保即使发送途中重启也不会重复轰炸
          await this.store.markTriggered(current.id, { now: this.now(), missed: false })

          const delivered = []
          for (let i = 0; i < messages.length; i += 1) {
            if (this.stopped || this.isPanic()) break
            if (i > 0) await this.pause(this.controller.signal).catch(() => {})
            const out = await this.deliver(current.umo, messages[i], this.controller.signal)
            if (!out?.ok) {
              this.audit('reminder-deliver-failed', { id: current.id, reason: out?.reason || 'send-failed' })
              break
            }
            delivered.push(messages[i])
          }
          if (delivered.length) {
            await this.record(current.umo, delivered.join('\n'))
            this.audit('reminder-delivered', { id: current.id, repeat: current.repeat, bubbles: delivered.length })
            return true
          }
          return false
        })
        if (sent) triggered += 1
      }
      return { triggered, skipped }
    } finally {
      this.controller = null
      this.running = false
    }
  }
}
