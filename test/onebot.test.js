import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  GroupContextBuffer,
  OneBotReverseWsServer,
  OutboundIdTracker,
  detectGroupTrigger,
  parseOneBotSegments,
} from '../lib/onebot.js'

test('onebot: parseOneBotSegments 解析文本、@、引用、图片、mface 与不支持媒体', () => {
  const parsed = parseOneBotSegments([
    { type: 'reply', data: { id: 'm-1' } },
    { type: 'at', data: { qq: '10001' } },
    { type: 'text', data: { text: ' 你好 ' } },
    { type: 'image', data: { url: 'https://example.invalid/a.png', file: 'a.png' } },
    { type: 'mface', data: { url: 'https://example.invalid/a.png', file: 'dup.png' } },
    { type: 'mface', data: { url: 'https://example.invalid/b.gif', file: 'b.gif' } },
    { type: 'record', data: { file: 'voice.amr' } },
  ])
  assert.equal(parsed.text, '你好')
  assert.deepEqual(parsed.atTargets, ['10001'])
  assert.deepEqual(parsed.replyIds, ['m-1'])
  assert.equal(parsed.images.length, 2)
  assert.equal(parsed.hasUnsupportedMedia, true)
})

test('onebot: detectGroupTrigger 覆盖 @/回复/叫名及防误触发', () => {
  const outbound = new OutboundIdTracker()
  outbound.remember('bot-msg-1')
  const check = (segs, extra = {}) => detectGroupTrigger({
    segments: parseOneBotSegments(segs),
    selfId: '99999',
    senderId: '22222',
    groupNames: ['QQ 伙伴', '伙伴'],
    outboundIds: outbound,
    ...extra,
  })
  assert.equal(check([{ type: 'at', data: { qq: '99999' } }, { type: 'text', data: { text: '在吗' } }]), 'mention')
  assert.equal(check([{ type: 'reply', data: { id: 'x' } }, { type: 'text', data: { text: '嗯' } }], { replySenderId: '99999' }), 'reply')
  assert.equal(check([{ type: 'reply', data: { id: 'bot-msg-1' } }, { type: 'text', data: { text: '哈哈' } }]), 'reply')
  assert.equal(check([{ type: 'reply', data: { id: 'bot-msg-1' } }, { type: 'text', data: { text: '哈哈' } }], { replySenderId: '33333' }), '')
  assert.equal(check([{ type: 'text', data: { text: '伙伴今天吃啥' } }]), 'name')
  assert.equal(check([{ type: 'at', data: { qq: '33333' } }, { type: 'text', data: { text: '伙伴' } }]), 'name')
  assert.equal(check([{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: '开饭了' } }]), '')
  assert.equal(check([{ type: 'text', data: { text: '伙伴' } }], { senderId: '99999' }), '')
})

test('onebot: GroupContextBuffer 限条数、限字数、去重与隔离', () => {
  const buf = new GroupContextBuffer()
  assert.deepEqual(buf.observe('10001', '20001', '第一句', 'm1', { triggered: false, enabled: true }), [])
  assert.equal(buf.observe('10001', '20001', '第一句', 'm1', { triggered: false, enabled: true }), null)
  const snap = buf.observe('10001', '20002', '伙伴', 'm2', { triggered: true, enabled: true })
  assert.equal(snap.length, 1)
  assert.equal(snap[0].text, '第一句')
  assert.deepEqual(buf.observe('10001', '20002', '伙伴', 'm3', { triggered: true, enabled: true }), [])
  for (let i = 0; i < 12; i += 1) {
    buf.observe('10001', '20001', '甲'.repeat(250), `x-${i}`, { triggered: false, enabled: true })
  }
  const bounded = buf.observe('10001', '20001', '伙伴', 'x-end', { triggered: true, enabled: true })
  assert.ok(bounded.length <= 8)
  assert.ok(bounded.reduce((n, item) => n + item.text.length, 0) <= 1200)
  assert.deepEqual(buf.observe('99999', '20001', '伙伴', 'other-1', { triggered: true, enabled: true }), [])
})

test('onebot: 反向 WS 服务端鉴权、心跳与事件收发', async () => {
  const received = []
  const server = new OneBotReverseWsServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    getTokens: () => ['secret-ws-token'],
    onEvent: (ev) => received.push(ev),
  })
  const addr = await server.start()
  try {
    // 1) 错误 token 必须被 401 拒绝
    const badClosed = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?access_token=wrong`)
      ws.addEventListener('error', () => resolve(true))
      ws.addEventListener('open', () => { ws.close(); resolve(false) })
    })
    assert.equal(badClosed, true)
    assert.equal(server.connected, false)

    // 2) 正确 token 连接并发送心跳与消息事件
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?access_token=secret-ws-token`)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    })
    assert.equal(server.connected, true)
    ws.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 1000099 }))
    ws.send(JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '你好' } }] }))
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(server.selfId, '1000099')
    assert.ok(server.lastHeartbeatAt > 0)
    assert.equal(received.length, 1)
    assert.equal(received[0].user_id, 10001)
    ws.close()
    await new Promise((resolve) => setTimeout(resolve, 40))
  } finally {
    await server.stop()
  }
})
