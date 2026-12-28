import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ReminderScheduler,
  ReminderStore,
  composeReminderMessage,
  nextRepeatDueAt,
  parseReminderReply,
  parseReminderTime,
} from '../lib/reminders.js'
import { executeMasterCommand, parseMasterCommand } from '../lib/commands.js'

const MASTER_UMO = 'qq:private:10001'
const OTHER_UMO = 'qq:private:20002'

test('reminders: 时间解析支持相对分钟、北京绝对时间与 HH:mm 顺延', () => {
  // 2026-12-18 10:00:00 +08:00
  const now = Date.parse('2026-12-18T10:00:00+08:00')
  const rel = parseReminderTime({ inMinutes: 30 }, now)
  assert.equal(rel.ok, true)
  assert.equal(rel.dueAt, now + 30 * 60_000)

  const abs = parseReminderTime({ dueAt: '2026-12-19 08:30' }, now)
  assert.equal(abs.ok, true)
  assert.equal(abs.dueAt, Date.parse('2026-12-19T08:30:00+08:00'))

  // 当天未过时间
  const sameDay = parseReminderTime({ dueAt: '14:15' }, now)
  assert.equal(sameDay.ok, true)
  assert.equal(sameDay.dueAt, Date.parse('2026-12-18T14:15:00+08:00'))

  // 当天已过时间自动顺延明天
  const nextDay = parseReminderTime({ dueAt: '09:00' }, now)
  assert.equal(nextDay.ok, true)
  assert.equal(nextDay.dueAt, Date.parse('2026-12-19T09:00:00+08:00'))

  // 过去绝对时间拒绝
  const past = parseReminderTime({ dueAt: '2026-12-18 09:00' }, now)
  assert.equal(past.ok, false)
  assert.equal(past.reason, 'time-in-past')

  // 周期计算
  assert.equal(nextRepeatDueAt(Date.parse('2026-12-18T09:00:00+08:00'), 'daily', now), Date.parse('2026-12-19T09:00:00+08:00'))
  assert.equal(nextRepeatDueAt(Date.parse('2026-12-18T09:00:00+08:00'), 'weekly', now), Date.parse('2026-12-25T09:00:00+08:00'))
})

test('reminders: Store 增删改查、敏感词拦截与持久化', async () => {
  let saved = null
  let clock = Date.parse('2026-12-18T10:00:00+08:00')
  const store = new ReminderStore({
    now: () => clock,
    save: async (snap) => { saved = snap },
  })

  const added = await store.add({ umo: MASTER_UMO, text: '明天早上交实验报告', inMinutes: 60, repeat: 'daily' })
  assert.equal(added.ok, true)
  assert.match(added.item.id, /^rem-[0-9a-f]{6}$/)
  assert.equal(saved.items.length, 1)

  // 敏感信息被 guardOutbound 拒绝
  const bad = await store.add({ umo: MASTER_UMO, text: '记住密码 sk-1234567890abcdef1234567890', inMinutes: 10 })
  assert.equal(bad.ok, false)

  // 列表仅看 pending
  assert.equal(store.list({ umo: MASTER_UMO }).length, 1)
  assert.equal(store.list({ umo: OTHER_UMO }).length, 0)

  // 取消后移出 pending
  const cancelled = await store.cancel(added.item.id, { umo: MASTER_UMO })
  assert.equal(cancelled.ok, true)
  assert.equal(store.list({ umo: MASTER_UMO }).length, 0)
  assert.equal(store.list({ umo: MASTER_UMO, includeDone: true }).length, 1)
})

test('reminders: Scheduler 到点自然开口、失败降级直发、周期顺延、过久过期不轰炸与 panic 暂停', async () => {
  let clock = Date.parse('2026-12-18T10:00:00+08:00')
  let panic = false
  const delivered = []
  const recorded = []
  const store = new ReminderStore({ now: () => clock })

  const once = await store.add({ umo: MASTER_UMO, text: '喝水', inMinutes: 10, repeat: 'none' })
  const daily = await store.add({ umo: MASTER_UMO, text: '背单词', inMinutes: 20, repeat: 'daily' })
  const other = await store.add({ umo: OTHER_UMO, text: '非主人提醒', inMinutes: 5, repeat: 'none' })
  assert.equal(once.ok && daily.ok && other.ok, true)

  const scheduler = new ReminderScheduler({
    store,
    isMaster: (u) => u === MASTER_UMO,
    isPanic: () => panic,
    now: () => clock,
    compose: async (rem) => {
      if (rem.text === '背单词') throw new Error('llm-timeout')
      return { ok: true, messages: [`到点啦，记得${rem.text}哦。`] }
    },
    deliver: async (umo, text) => {
      delivered.push({ umo, text })
      return { ok: true }
    },
    record: async (umo, text) => { recorded.push({ umo, text }) },
  })

  // panic 状态下不触发
  panic = true
  clock += 15 * 60_000
  let res = await scheduler.tick()
  assert.equal(res.triggered, 0)
  assert.equal(delivered.length, 0)

  // 解除 panic：once 到点走自然开口，other 非主人被忽略
  panic = false
  res = await scheduler.tick()
  assert.equal(res.triggered, 1)
  assert.deepEqual(delivered, [{ umo: MASTER_UMO, text: '到点啦，记得喝水哦。' }])
  assert.equal(recorded.length, 1)
  assert.equal(store.list({ umo: MASTER_UMO }).length, 1) // 仅剩 daily

  // 再过 10 分钟：daily 到点，compose 抛错后自动降级直发，且自动顺延到明天
  clock += 10 * 60_000
  res = await scheduler.tick()
  assert.equal(res.triggered, 1)
  assert.equal(delivered[1].text, '提醒一下:背单词')
  const remaining = store.list({ umo: MASTER_UMO })
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].id, daily.item.id)
  assert.ok(remaining[0].dueAt > clock + 23 * 3600_000)

  // 超过 6 小时过旧提醒不补发轰炸
  const stale = await store.add({ umo: MASTER_UMO, text: '很久以前的事', inMinutes: 5 })
  assert.equal(stale.ok, true)
  clock += 8 * 3600_000
  const beforeLen = delivered.length
  res = await scheduler.tick()
  assert.equal(delivered.length, beforeLen)
  assert.equal(res.skipped, 1)
})

test('reminders: composeReminderMessage 流式解析与 !remind 主人命令', async () => {
  const fakeLlm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: '{"messages":["时间到啦，该去取快递了。"]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const composed = await composeReminderMessage(fakeLlm, {
    provider: 'p',
    model: 'm',
    card: '温柔简洁',
    state: { mood: 'calm' },
    reminder: { text: '取快递', repeat: 'none' },
    address: '主人',
  })
  assert.equal(composed.ok, true)
  assert.deepEqual(composed.messages, ['时间到啦，该去取快递了。'])
  assert.equal(parseReminderReply('```json\n{"messages":["记得关火"]}\n```').ok, true)

  // !remind 主人命令解析与执行
  const store = new ReminderStore()
  const added = await store.add({ umo: MASTER_UMO, text: '收衣服', inMinutes: 30 })
  const parsedList = parseMasterCommand('!remind')
  assert.equal(parsedList.name, 'remind')
  const manageReminders = {
    list: async (u) => store.list({ umo: u }),
    cancel: async (u, id) => store.cancel(id, { umo: u }),
    clear: async (u) => store.clearPending({ umo: u }),
  }
  const listText = await executeMasterCommand(parsedList, { umo: MASTER_UMO, manageReminders })
  assert.match(listText, new RegExp(added.item.id))
  const delText = await executeMasterCommand(parseMasterCommand(`!remind del ${added.item.id}`), { umo: MASTER_UMO, manageReminders })
  assert.match(delText, /已取消提醒/)
})
