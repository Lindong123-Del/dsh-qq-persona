import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createDashboardHandler, isLoopbackHostHeader } from '../lib/dashboard.js'
import { MemoryStore } from '../lib/memory.js'
import { ReminderStore } from '../lib/reminders.js'
import { StickerLibrary } from '../lib/sticker-library.js'

const MASTER_UMO = 'qq:private:10001'
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

test('dashboard: Host 校验仅放行回环地址', () => {
  assert.equal(isLoopbackHostHeader('127.0.0.1:3188'), true)
  assert.equal(isLoopbackHostHeader('localhost:3188'), true)
  assert.equal(isLoopbackHostHeader('[::1]:3188'), true)
  assert.equal(isLoopbackHostHeader('evil.example.com'), false)
  assert.equal(isLoopbackHostHeader('192.168.1.10:3188'), false)
})

test('dashboard: HTML、概览、急停/模型、提醒、记忆归档与恢复、日记、表情包画廊及 CSRF 防护', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-qq-dash-'))
  let panic = false
  const models = { private: { provider: 'p1', model: 'm1' }, group: null, proactive: null, compact: null }
  const memory = new MemoryStore({ dbPath: join(dir, 'memory.sqlite') }).open()
  const reminders = new ReminderStore()
  const stickers = new StickerLibrary(join(dir, 'stickers'))
  const auditPath = join(dir, 'audit.ndjson')
  await writeFile(auditPath, '{"ts":1,"event":"boot"}\n{"ts":2,"event":"inbound"}\n', 'utf8')

  // 预置记忆、日记与表情包
  const wRes = memory.writeFacts(MASTER_UMO, ['喜欢喝乌龙茶，平时不加糖'], { source: 'test' })
  assert.equal(wRes.added, 1)
  const jRes = memory.journalWrite('今天风很轻，泡了一杯热乌龙茶，慢慢整理了手头的琐事，心情比昨天平静许多。', { mood: 'calm', energy: 0.8, expression: 'warm' })
  assert.equal(jRes.ok, true)
  const imgPath = join(dir, 'sample.png')
  await writeFile(imgPath, PNG_1X1)
  const savedSticker = await stickers.save(
    { dest: imgPath, attached: true, validated: true },
    { tag: 'happy', description: '开心比耶', isSticker: true, containsPrivateInfo: false },
  )
  assert.equal(savedSticker.ok, true)

  const handler = createDashboardHandler({
    getOverview: async () => ({ version: '2.1.0', panic, models, memoryReady: true, reminders: { enabled: true, pendingCount: reminders.list().length } }),
    setPanic: async (v) => { panic = v },
    setModelOverride: async (scope, spec) => { models[scope] = spec },
    resetModelOverrides: async (scope) => { models[scope] = null },
    getMasterUmo: () => MASTER_UMO,
    getReminderStore: () => reminders,
    getMemoryStore: () => memory,
    getGroupMemoryStore: () => null,
    getStickerLibrary: () => stickers,
    getAuditPath: () => auditPath,
  })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const handled = await handler(req, res, url)
    if (!handled) { res.writeHead(404); res.end('not found') }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const H = { 'Content-Type': 'application/json', 'X-DSH-Dashboard': '1' }

  try {
    // 1. 首页 HTML
    const homeRes = await fetch(`${base}/`)
    assert.equal(homeRes.status, 200)
    assert.match(await homeRes.text(), /dsh-qq-persona 本地控制台/)

    // 2. 写接口缺少 X-DSH-Dashboard 头时被 CSRF 守卫拦截
    const noHdr = await fetch(`${base}/api/panic`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panic: true }),
    })
    assert.equal(noHdr.status, 403)

    // 3. 急停与模型热切
    const panicRes = await fetch(`${base}/api/panic`, { method: 'POST', headers: H, body: JSON.stringify({ panic: true }) })
    assert.equal((await panicRes.json()).panic, true)
    assert.equal(panic, true)

    const modelRes = await fetch(`${base}/api/models`, { method: 'POST', headers: H, body: JSON.stringify({ scope: 'group', spec: 'p2/m2' }) })
    assert.equal((await modelRes.json()).ok, true)
    assert.deepEqual(models.group, { provider: 'p2', model: 'm2' })

    // 4. 提醒增查删
    const remAdd = await (await fetch(`${base}/api/reminders`, { method: 'POST', headers: H, body: JSON.stringify({ text: '交作业', inMinutes: 45 }) })).json()
    assert.equal(remAdd.ok, true)
    const remList = await (await fetch(`${base}/api/reminders`)).json()
    assert.equal(remList.items.length, 1)
    const remDel = await (await fetch(`${base}/api/reminders/${remAdd.item.id}`, { method: 'DELETE', headers: H })).json()
    assert.equal(remDel.ok, true)

    // 5. 记忆列表、归档与恢复
    const umos = await (await fetch(`${base}/api/memory/umos`)).json()
    assert.equal(umos.umos.length, 1)
    const facts = await (await fetch(`${base}/api/memory/facts?umo=${encodeURIComponent(MASTER_UMO)}`)).json()
    assert.equal(facts.facts.length, 1)
    const fid = facts.facts[0].id
    await fetch(`${base}/api/memory/facts/${fid}/archive`, { method: 'POST', headers: H, body: JSON.stringify({ umo: MASTER_UMO }) })
    let after = await (await fetch(`${base}/api/memory/facts?umo=${encodeURIComponent(MASTER_UMO)}&includeArchived=0`)).json()
    assert.equal(after.facts.length, 0)
    await fetch(`${base}/api/memory/facts/${fid}/restore`, { method: 'POST', headers: H, body: JSON.stringify({ umo: MASTER_UMO }) })
    after = await (await fetch(`${base}/api/memory/facts?umo=${encodeURIComponent(MASTER_UMO)}&includeArchived=0`)).json()
    assert.equal(after.facts.length, 1)

    // 6. 日记与审计日志
    const journals = await (await fetch(`${base}/api/journals`)).json()
    assert.equal(journals.entries.length, 1)
    const audit = await (await fetch(`${base}/api/audit`)).json()
    assert.equal(audit.events.length, 2)
    assert.equal(audit.events[0].event, 'inbound')

    // 7. 表情包列表、图片预览、改标签与删除
    const stList = await (await fetch(`${base}/api/stickers`)).json()
    assert.equal(stList.entries.length, 1)
    const imgRes = await fetch(`${base}/api/stickers/${savedSticker.id}/image`)
    assert.equal(imgRes.status, 200)
    assert.equal(imgRes.headers.get('content-type'), 'image/png')
    const patchRes = await (await fetch(`${base}/api/stickers/${savedSticker.id}`, {
      method: 'PATCH',
      headers: H,
      body: JSON.stringify({ tag: 'hug', description: '抱抱比耶' }),
    })).json()
    assert.equal(patchRes.ok, true)
    assert.equal(patchRes.entry.tag, 'hug')
    const delRes = await (await fetch(`${base}/api/stickers/${savedSticker.id}`, { method: 'DELETE', headers: H })).json()
    assert.equal(delRes.ok, true)
    assert.equal((await (await fetch(`${base}/api/stickers`)).json()).entries.length, 0)
  } finally {
    server.close()
    memory.close()
    await rm(dir, { recursive: true, force: true })
  }
})
