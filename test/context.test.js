// 直连 NapCat（OneBot v11 WS + HTTP）+ 真实 SQLite + 桩 DSH 服务的端到端集成测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/index.js'
import { MemoryStore } from '../lib/memory.js'

async function withDirectBridge(options, run) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-persona-v2-'))
  const env = { home: process.env.DSH_HOME, data: process.env.DSH_QQ_PERSONA_DATA_DIR }
  process.env.DSH_HOME = root
  process.env.DSH_QQ_PERSONA_DATA_DIR = join(root, 'data')

  await mkdir(join(root, 'qq-bridge'), { recursive: true })
  await writeFile(join(root, 'qq-bridge', 'secrets.json'), JSON.stringify({
    master_uin: '10001',
    bot_uin: '99999',
    napcat_http_token: 'http-secret',
    napcat_ws_token: 'ws-secret',
  }))

  // 预置历史键，验证直连模式按尾号无缝续接原记忆与会话。
  const seed = new MemoryStore({ dbPath: join(root, 'qq-bridge', 'memory.sqlite') }).open()
  seed.writeFacts('legacy:FriendMessage:10001', ['养了一只叫年糕的猫'], { pinned: true })
  seed.close()

  // Mock NapCat HTTP API
  const sentPrivate = []
  const sentGroup = []
  const quotedMsgs = new Map()
  let msgSeq = 100
  const napcatServer = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const action = req.url.replace(/^\/+/, '')
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      if (action === 'get_status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }))
        return
      }
      if (action === 'get_msg') {
        const found = quotedMsgs.get(String(body.message_id))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(found ? { status: 'ok', retcode: 0, data: found } : { status: 'failed', retcode: 100 }))
        return
      }
      if (action === 'send_private_msg') {
        const id = ++msgSeq
        sentPrivate.push({ user_id: String(body.user_id), message: body.message, message_id: String(id) })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: id } }))
        return
      }
      if (action === 'send_group_msg') {
        const id = ++msgSeq
        sentGroup.push({ group_id: String(body.group_id), message: body.message, message_id: String(id) })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: id } }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'failed', retcode: 404 }))
    })
  })
  await new Promise((resolve) => napcatServer.listen(0, '127.0.0.1', resolve))
  const napcatPort = napcatServer.address().port

  const disposers = []
  const agents = new Map()
  const modelSeen = []
  const userInputs = []
  let compactCalls = 0
  let turnHandler = async ({ tools }) => {
    await tools.get('qq_reply').execute({ messages: ['嗯，我在听。'] })
  }

  const services = {
    attachments: { async saveImage({ data, mediaType }) { return { id: `att-${data.length}`, mediaType } } },
    sessions: { get: (id) => agents.get(id)?.session, list: () => [] },
    commands: {
      async execute(agent, command) {
        compactCalls += 1
        assert.equal(command, '/compact')
        agent.session.events.splice(0)
        return { result: { kind: 'success' } }
      },
    },
  }
  services.agents = {
    get: (id) => agents.get(id),
    dispose: async (id) => { agents.delete(id) },
    async create({ sessionId, agentOptions, setup }) {
      modelSeen.push({ sessionId, ...agentOptions })
      const tools = new Map()
      let guard = () => undefined
      const agentCtx = {
        systemPrompt: { section: () => {} },
        tools: {
          register: (tool) => tools.set(tool.name, tool),
          guard: (fn) => { guard = fn },
          restrict: () => {},
        },
      }
      if (setup) await setup(agentCtx)
      const session = { id: sessionId, events: [], snapshotEvents() { return this.events } }
      let idle = Promise.resolve()
      const agent = {
        session,
        ctx: agentCtx,
        status: 'idle',
        followup(message) {
          this.status = 'running'
          session.events.push({ type: 'user/message', data: { message } })
          idle = (async () => {
            const text = message.content.find((p) => p.type === 'text')?.text || ''
            if (text.startsWith('[本机内部记忆整理')) {
              assert.ok(guard({ name: 'qq_reply' }))
              assert.equal(guard({ name: 'recovery_write' }), undefined)
              await tools.get('recovery_write').execute({
                relationship: '自然熟悉',
                topic: '聊猫',
                interaction: '轻松',
                pending: ['下次继续'],
              })
            } else {
              userInputs.push(text)
              await turnHandler({ tools, guard, text, message, agent })
            }
          })().finally(() => { agent.status = 'idle' })
        },
        whenIdle: () => idle,
      }
      agents.set(sessionId, agent)
      return { agent }
    },
  }
  const ctx = {
    ...services,
    logger: () => ({ info() {}, warn() {}, error() {} }),
    get: (k) => services[k],
    inject: (keys, fn) => (keys.every((k) => services[k]) ? fn(services) : () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }

  let ws
  try {
    const handle = apply(ctx, {
      host: '127.0.0.1',
      port: 0,
      wsHost: '127.0.0.1',
      wsPort: 0,
      napcatApiUrl: `http://127.0.0.1:${napcatPort}`,
      allowUsers: ['10002'],
      allowGroups: ['100001'],
      allowGroup: true,
      replyPauseMinMs: 0,
      replyPauseMaxMs: 0,
      pokeCooldownSec: 60,
      contextMaxTurns: 2,
      contextIdleMs: 600_000,
      ...options,
    })
    await handle.ready
    const wsPort = handle.wsServer.address.port
    const healthPort = handle.healthServer.address().port
    ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws?access_token=ws-secret`)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    })

    const waitFor = async (pred, timeoutMs = 3000) => {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        if (pred()) return
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error('timeout waiting for condition')
    }

    const push = (event) => ws.send(JSON.stringify({ self_id: 99999, ...event }))

    await run({
      push,
      waitFor,
      sentPrivate,
      sentGroup,
      quotedMsgs,
      userInputs,
      modelSeen,
      healthUrl: `http://127.0.0.1:${healthPort}/health`,
      setTurnHandler: (fn) => { turnHandler = fn },
      getCompactCalls: () => compactCalls,
      root,
    })
  } finally {
    try { ws?.close() } catch { /* ignore */ }
    for (const d of disposers) await d()
    await new Promise((resolve) => napcatServer.close(resolve))
    if (env.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = env.home
    if (env.data === undefined) delete process.env.DSH_QQ_PERSONA_DATA_DIR; else process.env.DSH_QQ_PERSONA_DATA_DIR = env.data
    await rm(root, { recursive: true, force: true })
  }
}

test('direct bridge: 历史私聊 UMO 无缝续接、主人控制指令与急停、戳一戳冷却与压缩', async () => {
  await withDirectBridge({}, async ({ push, waitFor, sentPrivate, userInputs, modelSeen, healthUrl, setTurnHandler, getCompactCalls }) => {
    // 1) 健康接口报告 OneBot 直连就绪
    const health = await (await fetch(healthUrl)).json()
    assert.equal(health.ok, true)
    assert.equal(health.onebot.connected, true)
    assert.ok(health.capabilities.includes('onebot-direct-ws'))

    // 2) 主人私聊无缝续接历史 legacy:FriendMessage:10001 里的“年糕的猫”记忆
    push({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '年糕今天乖吗' } }] })
    await waitFor(() => sentPrivate.length === 1)
    assert.match(userInputs[0], /叫年糕的猫/)
    assert.equal(sentPrivate[0].message[0].data.text, '嗯，我在听。')

    // 3) 主人 !status / !model / !compact 拦截执行且不进入对话历史
    const inputsBefore = userInputs.length
    push({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '!status' } }] })
    await waitFor(() => sentPrivate.length === 2)
    assert.match(sentPrivate[1].message[0].data.text, /OneBot WS：已连接/)
    assert.equal(userInputs.length, inputsBefore)

    push({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '!compact' } }] })
    await waitFor(() => sentPrivate.length === 3)
    assert.match(sentPrivate[2].message[0].data.text, /原生压缩/)
    assert.equal(getCompactCalls(), 1)

    // 4) !model 切换模型，下一轮按新模型创建 agent
    push({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '!model openai/gpt-4.1-mini' } }] })
    await waitFor(() => sentPrivate.length === 4)
    assert.match(sentPrivate[3].message[0].data.text, /openai\/gpt-4\.1-mini/)

    // 5) !panic 阻断普通聊天与戳一戳，直到 !resume
    push({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '!panic' } }] })
    await waitFor(() => sentPrivate.length === 5)
    assert.match(sentPrivate[4].message[0].data.text, /全局急停/)

    push({ post_type: 'message', message_type: 'private', user_id: 10002, message: [{ type: 'text', data: { text: '急停期间发消息' } }] })
    push({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', user_id: 10001, target_id: 99999 })
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(sentPrivate.length, 5)

    // 解除急停
    push({ post_type: 'message', message_type: 'private', user_id: 10001, message: [{ type: 'text', data: { text: '!resume' } }] })
    await waitFor(() => sentPrivate.length === 6)
    assert.match(sentPrivate[5].message[0].data.text, /已解除急停/)

    // 6) 戳一戳自然回应 + 冷却防刷屏 + 新模型生效
    setTurnHandler(async ({ tools, text }) => {
      assert.match(text, /戳了戳你/)
      await tools.get('qq_reply').execute({ text: '干嘛戳我呀' })
    })
    push({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', user_id: 10001, target_id: 99999 })
    await waitFor(() => sentPrivate.length === 7)
    assert.equal(sentPrivate[6].message[0].data.text, '干嘛戳我呀')
    assert.equal(modelSeen[modelSeen.length - 1].model, 'gpt-4.1-mini')

    // 冷却期内再戳不重复回复
    push({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', user_id: 10001, target_id: 99999 })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(sentPrivate.length, 7)

    // 7) 普通联系人发 !panic 不会触发急停（也不拥有主人工具）
    setTurnHandler(async ({ tools, guard }) => {
      assert.equal(tools.has('qq_qzone_post'), false)
      assert.ok(guard({ name: 'qq_qzone_post' }))
      await tools.get('qq_reply').execute({ text: '普通回复' })
    })
    push({ post_type: 'message', message_type: 'private', user_id: 10002, message: [{ type: 'text', data: { text: '!panic' } }] })
    await waitFor(() => sentPrivate.length === 8)
    assert.equal(sentPrivate[7].message[0].data.text, '普通回复')
  })
})
