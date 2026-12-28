// OneBot v11 直连层：零依赖反向 WebSocket 服务端 + 本机 HTTP API 客户端 + 段解析与群背景缓冲。
//
// 设计原则：
//   - 零第三方依赖：使用 Node 内置 http/crypto 实现 RFC 6455 WS 服务端，pnpm link 无需宿主装 ws；
//   - 仅限本机回环地址（127.0.0.1 / localhost / ::1）；
//   - 所有消息段解析、群触发判定、群短期背景缓冲均为纯逻辑，可直接单测。

import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename } from 'node:path'

import { isLoopbackHttpUrl } from './qzone.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024

function safeTokenEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  if (left.length !== right.length) return false
  return left.length === 0 || timingSafeEqual(left, right)
}

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const len = body.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, body])
}

/**
 * 轻量 RFC 6455 服务端单连接帧解析器。
 * 支持分片重组、客户端 mask 解码、ping/pong 与 close。
 */
export class WsConnection {
  constructor(socket, { onMessage, onClose } = {}) {
    this.socket = socket
    this.onMessage = onMessage || (() => {})
    this.onClose = onClose || (() => {})
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.fragmentOpcode = 0
    this.closed = false

    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('close', () => this._finish())
    socket.on('error', () => this._finish())
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false
    try {
      this.socket.write(encodeWsFrame(0x1, Buffer.from(String(text), 'utf8')))
      return true
    } catch {
      return false
    }
  }

  close(code = 1000) {
    if (this.closed) return
    this.closed = true
    try {
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(code, 0)
      if (!this.socket.destroyed) this.socket.end(encodeWsFrame(0x8, payload))
    } catch { /* ignore */ }
    this.onClose()
  }

  _finish() {
    if (this.closed) return
    this.closed = true
    this.onClose()
  }

  _onData(chunk) {
    if (this.closed) return
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    while (this.buffer.length >= 2) {
      const first = this.buffer[0]
      const second = this.buffer[1]
      const fin = Boolean(first & 0x80)
      const opcode = first & 0x0f
      const masked = Boolean(second & 0x80)
      let payloadLen = second & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (this.buffer.length < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(MAX_WS_PAYLOAD_BYTES)) { this.close(1009); return }
        payloadLen = Number(big)
        offset = 10
      }
      if (payloadLen > MAX_WS_PAYLOAD_BYTES) { this.close(1009); return }
      const maskLen = masked ? 4 : 0
      const frameLen = offset + maskLen + payloadLen
      if (this.buffer.length < frameLen) return
      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null
      const dataStart = offset + maskLen
      const payload = Buffer.from(this.buffer.subarray(dataStart, frameLen))
      this.buffer = this.buffer.subarray(frameLen)
      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3]
      }

      if (opcode === 0x8) { // close
        this.close(1000)
        return
      }
      if (opcode === 0x9) { // ping
        if (!this.socket.destroyed) this.socket.write(encodeWsFrame(0xA, payload))
        continue
      }
      if (opcode === 0xA) continue // pong

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) this.onMessage(payload.toString('utf8'))
        } else {
          this.fragmentOpcode = opcode
          this.fragments = [payload]
        }
      } else if (opcode === 0x0 && this.fragmentOpcode) {
        this.fragments.push(payload)
        const total = this.fragments.reduce((sum, b) => sum + b.length, 0)
        if (total > MAX_WS_PAYLOAD_BYTES) { this.close(1009); return }
        if (fin) {
          const full = Buffer.concat(this.fragments)
          const op = this.fragmentOpcode
          this.fragments = []
          this.fragmentOpcode = 0
          if (op === 0x1) this.onMessage(full.toString('utf8'))
        }
      }
    }
  }
}

/**
 * OneBot v11 反向 WebSocket 服务端：默认监听 127.0.0.1:6199/ws，接住 NapCat 的 websocketClients。
 */
export class OneBotReverseWsServer {
  constructor({ host = '127.0.0.1', port = 6199, path = '/ws', getTokens = () => [], onEvent = () => {}, logger = null } = {}) {
    this.host = host
    this.port = port
    this.path = path.startsWith('/') ? path : `/${path}`
    this.getTokens = getTokens
    this.onEvent = onEvent
    this.logger = logger
    this.connections = new Set()
    this.selfId = ''
    this.lastEventAt = 0
    this.lastHeartbeatAt = 0
    this.server = null
  }

  get connected() {
    return this.connections.size > 0
  }

  get address() {
    return this.server?.address() || null
  }

  _extractToken(req, url) {
    const auth = String(req.headers.authorization || '')
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
    return String(url.searchParams.get('access_token') || '').trim()
  }

  _isAuthorized(provided) {
    const allowed = (Array.isArray(this.getTokens()) ? this.getTokens() : [this.getTokens()])
      .map((t) => String(t || '').trim()).filter(Boolean)
    if (!allowed.length) return true
    return allowed.some((expected) => safeTokenEquals(provided, expected))
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = createServer((_req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Upgrade Required')
      })
      server.on('upgrade', (req, socket) => {
        try {
          const url = new URL(req.url || '/', `http://${this.host}:${this.port}`)
          if (url.pathname !== this.path && url.pathname !== `${this.path}/`) {
            socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
            return
          }
          if (!this._isAuthorized(this._extractToken(req, url))) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
            this.logger?.warn?.('onebot ws rejected unauthorized connection')
            return
          }
          const key = String(req.headers['sec-websocket-key'] || '').trim()
          if (!key) {
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
            return
          }
          const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
          socket.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            '\r\n',
          ].join('\r\n'))
          const selfHeader = String(req.headers['x-self-id'] || '').trim()
          if (/^\d{5,12}$/.test(selfHeader)) this.selfId = selfHeader
          const conn = new WsConnection(socket, {
            onMessage: (raw) => this._handleRaw(raw),
            onClose: () => { this.connections.delete(conn) },
          })
          this.connections.add(conn)
          this.logger?.info?.('onebot ws connected (self=%s)', this.selfId || 'unknown')
        } catch {
          try { socket.destroy() } catch { /* ignore */ }
        }
      })
      server.on('error', reject)
      server.listen(this.port, this.host, () => {
        this.server = server
        resolve(server.address())
      })
    })
  }

  _handleRaw(raw) {
    let payload
    try { payload = JSON.parse(raw) } catch { return }
    if (!payload || typeof payload !== 'object') return
    const now = Date.now()
    this.lastEventAt = now
    if (/^\d{5,12}$/.test(String(payload.self_id || ''))) this.selfId = String(payload.self_id)
    if (payload.post_type === 'meta_event') {
      if (payload.meta_event_type === 'heartbeat') this.lastHeartbeatAt = now
      return
    }
    try {
      Promise.resolve(this.onEvent(payload)).catch((err) => {
        this.logger?.warn?.('onebot event handler failed: %s', err?.message ?? err)
      })
    } catch (err) {
      this.logger?.warn?.('onebot event dispatch failed: %s', err?.message ?? err)
    }
  }

  async stop() {
    for (const conn of [...this.connections]) conn.close(1001)
    this.connections.clear()
    if (!this.server) return
    const server = this.server
    this.server = null
    await Promise.race([
      new Promise((resolve) => server.close(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ])
    server.closeAllConnections?.()
  }
}

/**
 * OneBot v11 本机 HTTP API 客户端（仅允许回环地址）。
 */
export class OneBotHttpClient {
  constructor({ apiUrl = 'http://127.0.0.1:5700', getToken = () => '' } = {}) {
    this.apiUrl = String(apiUrl || 'http://127.0.0.1:5700').replace(/\/+$/, '')
    this.getToken = getToken
  }

  async call(action, params = {}, { timeoutMs = 15_000, signal } = {}) {
    if (!isLoopbackHttpUrl(this.apiUrl)) return { ok: false, reason: 'non-loopback-api' }
    const token = String(this.getToken() || '').trim()
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) signals.push(signal)
    const mergedSignal = signals.length > 1 && AbortSignal.any ? AbortSignal.any(signals) : signals[0]
    try {
      const response = await fetch(`${this.apiUrl}/${action}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(params || {}),
        signal: mergedSignal,
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.status !== 'ok' || Number(body.retcode) !== 0) {
        return { ok: false, reason: `onebot-http-${response.status}`, status: body?.status, retcode: body?.retcode, data: body?.data }
      }
      return { ok: true, data: body.data }
    } catch (err) {
      return { ok: false, reason: err?.name === 'AbortError' ? 'aborted' : 'network-error' }
    }
  }

  async getStatus(signal) {
    const res = await this.call('get_status', {}, { timeoutMs: 3000, signal })
    return { ok: res.ok, online: res.ok && res.data?.online === true, good: res.ok && res.data?.good === true }
  }

  async getMsg(messageId, signal) {
    if (!messageId) return null
    const idNum = Number(messageId)
    const res = await this.call('get_msg', { message_id: Number.isFinite(idNum) ? idNum : String(messageId) }, { timeoutMs: 5000, signal })
    return res.ok ? res.data : null
  }

  async sendPrivateMsg(userId, message, signal) {
    const res = await this.call('send_private_msg', { user_id: Number(userId), message }, { signal })
    return res.ok ? { ok: true, messageId: res.data?.message_id != null ? String(res.data.message_id) : '' } : res
  }

  async sendGroupMsg(groupId, message, signal) {
    const res = await this.call('send_group_msg', { group_id: Number(groupId), message }, { signal })
    return res.ok ? { ok: true, messageId: res.data?.message_id != null ? String(res.data.message_id) : '' } : res
  }

  async sendText({ chatType, userId, groupId, text, signal }) {
    const segments = [{ type: 'text', data: { text: String(text || '') } }]
    return chatType === 'group'
      ? this.sendGroupMsg(groupId, segments, signal)
      : this.sendPrivateMsg(userId, segments, signal)
  }

  async sendLocalImage({ chatType, userId, groupId, filePath, signal }) {
    const bytes = await readFile(filePath)
    const segments = [{ type: 'image', data: { file: `base64://${bytes.toString('base64')}`, name: basename(filePath) } }]
    return chatType === 'group'
      ? this.sendGroupMsg(groupId, segments, signal)
      : this.sendPrivateMsg(userId, segments, signal)
  }
}

/**
 * 解析 OneBot v11 消息段（支持数组格式与字符串兜底）。
 */
export function parseOneBotSegments(message) {
  const result = {
    text: '',
    atTargets: [],
    replyIds: [],
    images: [],
    hasUnsupportedMedia: false,
  }
  if (typeof message === 'string') {
    result.text = message.trim()
    return result
  }
  if (!Array.isArray(message)) return result
  const textParts = []
  const seenUrls = new Set()
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    const type = String(seg.type || '').toLowerCase()
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {}
    if (type === 'text') {
      textParts.push(String(data.text || ''))
    } else if (type === 'at') {
      const qq = String(data.qq || '').trim()
      if (qq) result.atTargets.push(qq)
    } else if (type === 'reply') {
      const id = String(data.id || '').trim()
      if (id) result.replyIds.push(id)
    } else if (type === 'image' || type === 'mface') {
      const url = String(data.url || '').trim()
      const file = String(data.file || '').trim()
      const key = url || file
      if (!key || seenUrls.has(key)) continue
      seenUrls.add(key)
      result.images.push({
        kind: 'image',
        source: type,
        url: /^https?:\/\//i.test(url) ? url : (/^https?:\/\//i.test(file) ? file : ''),
        file,
        name: String(data.filename || data.file || `${type}.png`).trim(),
      })
    } else if (type === 'file' || type === 'video' || type === 'record') {
      result.hasUnsupportedMedia = true
    }
  }
  result.text = textParts.join('').trim()
  return result
}

/**
 * 群聊触发判定：@ 她、回复她、直接叫名三项独立成立。
 * 普通消息、只 @ 别人/全体、引用别人消息里的名字均不触发。
 */
export function detectGroupTrigger({ segments, selfId = '', senderId = '', groupNames = [], replySenderId = '', outboundIds = null } = {}) {
  const me = String(selfId || '').trim()
  const sender = String(senderId || '').trim()
  if (me && sender === me) return ''
  const parsed = segments || parseOneBotSegments([])
  if (me && parsed.atTargets.includes(me)) return 'mention'
  if (parsed.replyIds.length) {
    const quotedSender = String(replySenderId || '').trim()
    if (quotedSender) {
      if (me && quotedSender === me) return 'reply'
    } else if (outboundIds && parsed.replyIds.some((id) => outboundIds.has(id))) {
      return 'reply'
    }
  }
  const direct = String(parsed.text || '').toLowerCase()
  if (direct) {
    for (const rawName of Array.isArray(groupNames) ? groupNames : []) {
      const name = String(rawName || '').trim().toLowerCase()
      if (name && direct.includes(name)) return 'name'
    }
  }
  return ''
}

/**
 * 群聊短期内存背景环（不落盘）：同群保留最近 8 条 / 1200 字 / 30 分钟，触发时一次性取出。
 */
export class GroupContextBuffer {
  constructor({ maxMessages = 8, maxChars = 1200, maxAgeMs = 30 * 60_000, now = Date.now } = {}) {
    this.maxMessages = maxMessages
    this.maxChars = maxChars
    this.maxAgeMs = maxAgeMs
    this.now = now
    this.groups = new Map()
    this.seen = new Map()
  }

  observe(groupId, senderId, text, messageId = '', { triggered = false, enabled = true } = {}) {
    const gid = String(groupId || '').trim()
    const sid = String(senderId || '').trim()
    const mid = String(messageId || '').trim()
    if (!gid) return []
    const now = this.now()
    if (mid) {
      let seenSet = this.seen.get(gid)
      if (!seenSet) { seenSet = new Map(); this.seen.set(gid, seenSet) }
      for (const [k, ts] of seenSet) if (now - ts > this.maxAgeMs) seenSet.delete(k)
      if (seenSet.has(mid)) return null
      seenSet.set(mid, now)
      if (seenSet.size > 200) seenSet.delete(seenSet.keys().next().value)
    }
    if (!enabled) return []
    const queue = (this.groups.get(gid) || []).filter((item) => now - item.at <= this.maxAgeMs)
    if (triggered) {
      this.groups.delete(gid)
      return queue.map(({ senderId: s, text: t }) => ({ senderId: s, text: t }))
    }
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300)
    if (clean && /^\d{5,12}$/.test(sid)) {
      queue.push({ senderId: sid, text: clean, at: now })
      while (queue.length > this.maxMessages) queue.shift()
      let total = queue.reduce((sum, item) => sum + item.text.length, 0)
      while (queue.length > 1 && total > this.maxChars) {
        total -= queue.shift().text.length
      }
      this.groups.set(gid, queue)
    } else if (queue.length) {
      this.groups.set(gid, queue)
    } else {
      this.groups.delete(gid)
    }
    return []
  }
}

/**
 * 追踪近期出站消息 ID（含表情包），供群聊回复判定兜底。
 */
export class OutboundIdTracker {
  constructor(limit = 500) {
    this.limit = limit
    this.ids = new Set()
  }

  remember(messageId) {
    const id = String(messageId || '').trim()
    if (!id) return
    this.ids.delete(id)
    this.ids.add(id)
    while (this.ids.size > this.limit) this.ids.delete(this.ids.values().next().value)
  }

  has(messageId) {
    return this.ids.has(String(messageId || '').trim())
  }
}
