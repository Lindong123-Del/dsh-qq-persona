// dsh-qq-persona v2.0
// DeepSeek Harness 直连 NapCat（OneBot v11 反向 WS + HTTP）的独立 QQ 人格插件。
// 仅监听回环地址：OneBot WS（默认 :6199/ws）与健康检查（默认 :3188/health）。

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { executeMasterCommand, parseMasterCommand, parseModelSpec } from './commands.js'
import { escapeNotes, serializeContact } from './continuity.js'
import { replyMessages } from './conversation.js'
import { createDashboardHandler } from './dashboard.js'
import { GROUP_LIMITS, groupEnvelope, groupKey, groupMemberKey, groupSpeaker, isGroupKey } from './group.js'
import { JOURNAL_RECALL_LIMITS } from './journal-recall.js'
import { ReplyDelivery } from './latency.js'
import { ContextMaintenanceManager } from './maintenance.js'
import { cleanupInboundMedia, prepareInboundContent } from './media.js'
import { createHttpEmbedder } from './memory.js'
import {
  GroupContextBuffer,
  OneBotHttpClient,
  OneBotReverseWsServer,
  OutboundIdTracker,
  detectGroupTrigger,
  parseOneBotSegments,
} from './onebot.js'
import { formatBeijingTime, guardOutbound as guardOutboundImpl, renderInboundEnvelope as buildEnvelope } from './persona.js'
import { ProactiveChat, decideProactive } from './proactive.js'
import { buildSystemPrompt, buildTurnNotes, readPersonaTemplate, readSelfCard, readSelfState } from './prompt.js'
import {
  QZONE_MAX_CHARS,
  QZONE_VISIBILITY,
  buildQzonePayload,
  checkQzoneRate,
  commitQzoneRate,
  isLoopbackHttpUrl,
  parseQzoneResult,
  qzoneContentRejection,
} from './qzone.js'
import { ReminderScheduler, ReminderStore, composeReminderMessage } from './reminders.js'
import { StickerLibrary, collectionIntent } from './sticker-library.js'
import { STICKER_TAGS, checkStickerRate, commitStickerRate, isPathInside, pickSticker, sanitizeStickerTag } from './stickers.js'
import { registerPersonaTools } from './tools.js'

export const name = 'dsh-qq-persona'
export const inject = ['sessions', 'agents']

const HERE = dirname(fileURLToPath(import.meta.url))
const TEMPLATES_DIR = join(HERE, '..', 'templates')
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024
const LAST_STICKER_TTL_MS = 30 * 60_000
const INBOUND_MEDIA_MAX_AGE_MS = 24 * 60 * 60_000

const CAPABILITIES = [
  'onebot-direct-ws',
  'persona-private-text',
  'bounded-memory',
  'bm25-hybrid-memory',
  'optional-embeddings',
  'native-auto-compact',
  'recovery-card',
  'journal-state',
  'short-reply-bubbles',
  'proactive-master-chat',
  'master-journal-recall',
  'learned-stickers',
  'image-previews',
  'allowlisted-group-chat',
  'group-context',
  'group-member-memory',
  'group-stickers',
  'idle-context-maintenance',
  'early-validated-replies',
  'master-control-commands',
  'scenario-model-overrides',
  'poke-response',
  'time-awareness',
  'master-reminders',
  'local-dashboard',
]

const GUARD_REPLIES = [
  '这个我不太方便说，聊点别的？',
  '这个就不聊了，换个话题吧。',
  '嗯……这个我不太想说，我们聊点别的？',
]

let cachedPluginVersion
function pluginVersion() {
  if (cachedPluginVersion !== undefined) return cachedPluginVersion
  try {
    const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
    cachedPluginVersion = pkg.version ?? null
  } catch {
    cachedPluginVersion = null
  }
  return cachedPluginVersion
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function dataDir() {
  return process.env.DSH_QQ_PERSONA_DATA_DIR || join(dshHome(), 'dsh-qq-persona')
}

function createUserMessage(content) {
  return { id: randomUUID(), role: 'user', content, source: { kind: 'user' } }
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

async function loadJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return fallback }
}

async function atomicWriteJson(path, value) {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

function textOfAssistantMessage(message) {
  if (!message) return ''
  if (typeof message === 'string') return message.trim()
  if (!Array.isArray(message.content)) return String(message.content || '').trim()
  return message.content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

export function apply(ctx, rawConfig = {}) {
  const logger = ctx.logger?.('dsh-qq-persona') ?? console
  const home = () => dshHome()
  const sessionsFile = () => join(dataDir(), 'sessions.json')
  const runtimeFile = () => join(dataDir(), 'runtime.json')

  const primaryModel = {
    provider: String(rawConfig.provider || 'deepseek').trim() || 'deepseek',
    model: String(rawConfig.model || 'deepseek-v4.1-flash').trim() || 'deepseek-v4.1-flash',
  }
  const parseCfgModel = (val) => (val && typeof val === 'object' && val.provider && val.model)
    ? { provider: String(val.provider).trim(), model: String(val.model).trim() }
    : parseModelSpec(val)

  const config = {
    healthHost: String(rawConfig.host || '127.0.0.1').trim() || '127.0.0.1',
    healthPort: rawConfig.port === 0 ? 0 : (Number(rawConfig.port) > 0 ? Number(rawConfig.port) : 3188),
    wsHost: String(rawConfig.wsHost || '127.0.0.1').trim() || '127.0.0.1',
    wsPort: rawConfig.wsPort === 0 ? 0 : (Number(rawConfig.wsPort) > 0 ? Number(rawConfig.wsPort) : 6199),
    wsPath: String(rawConfig.wsPath || '/ws').trim() || '/ws',
    napcatApiUrl: String(rawConfig.napcatApiUrl || rawConfig.qzoneApiUrl || 'http://127.0.0.1:5700').trim(),
    allowPrivate: rawConfig.allowPrivate !== false,
    allowGroup: rawConfig.allowGroup === true,
    allowUsers: new Set((Array.isArray(rawConfig.allowUsers) ? rawConfig.allowUsers : []).map((v) => String(v || '').trim()).filter(Boolean)),
    allowGroups: new Set((Array.isArray(rawConfig.allowGroups) ? rawConfig.allowGroups : []).map((v) => String(v || '').trim()).filter(Boolean)),
    groupNames: (Array.isArray(rawConfig.groupNames) && rawConfig.groupNames.length
      ? rawConfig.groupNames
      : [rawConfig.personaName || 'QQ 伙伴']).map((v) => String(v || '').trim()).filter(Boolean),
    groupCardPath: String(rawConfig.groupCardPath || '').trim(),
    groupContextEnabled: rawConfig.groupContextEnabled !== false,
    personaName: String(rawConfig.personaName || 'QQ 伙伴').trim(),
    addressContact: String(rawConfig.addressContact || '先生').trim() || '先生',
    addressMaster: String(rawConfig.addressMaster || '主人').trim() || '主人',
    selfCardPath: String(rawConfig.selfCardPath || 'qq-bridge/self/self.card.md').trim(),
    selfModelPath: String(rawConfig.selfModelPath || 'qq-bridge/self/self.json').trim(),
    masterSecretsPath: String(rawConfig.masterSecretsPath || 'qq-bridge/secrets.json').trim(),
    memoryDir: String(rawConfig.memoryDir || 'qq-bridge/memory').trim(),
    memoryDbPath: String(rawConfig.memoryDbPath || 'qq-bridge/memory.sqlite').trim(),
    memoryRecentDays: Number(rawConfig.memoryRecentDays) > 0 ? Number(rawConfig.memoryRecentDays) : 7,
    memoryRecentLimit: Number(rawConfig.memoryRecentLimit) > 0 ? Number(rawConfig.memoryRecentLimit) : 50,
    memoryRenderChars: Number(rawConfig.memoryRenderChars) > 500 ? Number(rawConfig.memoryRenderChars) : 1800,
    memoryPromptChars: Math.max(600, Number(rawConfig.memoryPromptChars) || 1400),
    memoryRecentRenderLimit: Math.max(1, Number(rawConfig.memoryRecentRenderLimit) || 8),
    embeddingApiUrl: String(rawConfig.embeddingApiUrl || '').trim(),
    embeddingModel: String(rawConfig.embeddingModel || '').trim(),
    embeddingTimeoutMs: Math.max(500, Number(rawConfig.embeddingTimeoutMs) || 4000),
    contextAutoCompact: rawConfig.contextAutoCompact !== false,
    contextMaxTokens: Math.max(4000, Number(rawConfig.contextMaxTokens) || 12000),
    contextMaxTurns: Math.max(2, Number(rawConfig.contextMaxTurns) || 12),
    contextIdleMs: Math.max(10_000, Math.min(600_000, Number(rawConfig.contextIdleMs) || 60_000)),
    contextRetryTurns: 4,
    recoveryTemplatePath: String(rawConfig.recoveryTemplatePath || '').trim(),
    journalEnabled: rawConfig.journalEnabled === true,
    journalSelfWrite: rawConfig.journalSelfWrite !== false,
    journalPublishState: rawConfig.journalPublishState !== false,
    journalRecallEnabled: rawConfig.journalRecallEnabled === true,
    qzoneEnabled: rawConfig.qzoneEnabled === true,
    qzoneUgcRight: [1, 4, 16, 64, 128].includes(Number(rawConfig.qzoneUgcRight)) ? Number(rawConfig.qzoneUgcRight) : QZONE_VISIBILITY.self,
    qzoneMaxChars: Number(rawConfig.qzoneMaxChars) > 0 ? Math.min(1000, Number(rawConfig.qzoneMaxChars)) : QZONE_MAX_CHARS,
    qzoneDailyLimit: Number(rawConfig.qzoneDailyLimit) > 0 ? Number(rawConfig.qzoneDailyLimit) : 1,
    qzoneStatePath: String(rawConfig.qzoneStatePath || 'qq-bridge/qzone-state.json').trim(),
    inboundMediaDir: String(rawConfig.inboundMediaDir || 'qq-bridge/media/inbound').trim(),
    inboundImageMaxBytes: Math.round(Math.min(20, Math.max(1, Number(rawConfig.inboundImageMaxMb) || 5)) * 1024 * 1024),
    inboundImageMaxCount: Math.min(8, Math.max(1, Number(rawConfig.inboundImageMaxCount) || 4)),
    enablePythonPreview: rawConfig.enablePythonPreview !== false,
    stickerEnabled: rawConfig.stickerEnabled === true,
    stickerCollectEnabled: rawConfig.stickerCollectEnabled === true,
    stickerShareCollected: rawConfig.stickerShareCollected === true,
    stickerDir: String(rawConfig.stickerDir || 'qq-bridge/stickers').trim(),
    stickerCooldownSec: Math.max(0, Number(rawConfig.stickerCooldownSec) || 30),
    stickerDailyLimit: Math.max(1, Number(rawConfig.stickerDailyLimit) || 20),
    stickerStatePath: String(rawConfig.stickerStatePath || 'qq-bridge/sticker-state.json').trim(),
    stickerMaxBytes: Math.max(64 * 1024, Number(rawConfig.stickerMaxBytes) || 512 * 1024),
    privateSendEnabled: rawConfig.privateSendEnabled === true,
    privateSendDailyLimit: Math.max(1, Number(rawConfig.privateSendDailyLimit) || 5),
    replyPauseMinMs: Math.max(0, Math.min(3000, Number(rawConfig.replyPauseMinMs ?? 600))),
    replyPauseMaxMs: Math.max(0, Math.min(5000, Number(rawConfig.replyPauseMaxMs ?? 1400))),
    proactive: {
      enabled: rawConfig.proactiveEnabled === true,
      idleHours: Math.max(1, Number(rawConfig.proactiveIdleHours) || 2),
      dailyLimit: Math.max(1, Math.min(2, Number(rawConfig.proactiveDailyLimit) || 2)),
      startHour: 9,
      endHour: 23,
    },
    pokeEnabled: rawConfig.pokeEnabled !== false,
    pokeCooldownSec: Math.max(5, Number(rawConfig.pokeCooldownSec) || 60),
    remindersEnabled: rawConfig.remindersEnabled !== false,
    reminderTickMs: Math.max(5_000, Math.min(300_000, Number(rawConfig.reminderTickMs) || 30_000)),
    dashboardEnabled: rawConfig.dashboardEnabled !== false,
    auditPath: String(rawConfig.auditPath || 'qq-bridge/audit.ndjson').trim(),
    configModels: {
      private: primaryModel,
      group: parseCfgModel(rawConfig.groupModel),
      proactive: parseCfgModel(rawConfig.proactiveModel),
      compact: parseCfgModel(rawConfig.compactModel),
    },
  }
  config.replyPauseMaxMs = Math.max(config.replyPauseMinMs, config.replyPauseMaxMs)

  const personaCwd = join(home(), 'qq-bridge', 'work')
  const collectedStickers = new StickerLibrary(join(resolve(home(), config.stickerDir), 'collected'))
  const groupBuffer = new GroupContextBuffer()
  const outboundIds = new OutboundIdTracker(500)
  const pendingReply = new Map()
  const stickerTurns = new Map()
  const lastStickerImages = new Map()
  const groupPending = new Map()
  const pokeCooldowns = new Map()

  const state = {
    sessions: {},
    runtime: { panic: false, models: {} },
    memory: null,
    groupMemory: null,
    reminders: null,
    migrated: new Set(),
    restoring: new Map(),
    personaAgents: new WeakSet(),
    agentModels: new WeakMap(),
    lastText: new Map(),
    pendingFiles: new Map(),
    stickerState: null,
    privateSends: new Map(),
    contactQueues: new Map(),
    inboundPending: new Map(),
    contextTimers: new Map(),
    contextJobs: new Map(),
    contextTasks: new Set(),
    replyDeliveries: new Map(),
    checkpointing: new Set(),
    checkpointSaved: new Set(),
    journalRecallTurns: new Map(),
    groupMembers: new Map(),
    contextHealth: { status: 'idle', lastSuccessAt: null },
  }

  let stopping = false
  let proactiveChat = null
  let proactiveTimer = null
  let reminderScheduler = null
  let reminderTimer = null
  let guardCursor = 0
  let attachmentStore = null
  let commandsService = null

  const optional = (svc) => {
    try { return ctx.get?.(svc) ?? ctx[svc] ?? null } catch { return null }
  }
  try { ctx.inject(['attachments'], (c) => { attachmentStore = c.attachments; return () => { attachmentStore = null } }) } catch { /* ignore */ }
  try { ctx.inject(['commands'], (c) => { commandsService = c.commands; return () => { commandsService = null } }) } catch { /* ignore */ }

  // ── secrets.json（按 mtime/size 缓存，支持热轮换）────────────────────────────
  let secretsCache = { path: '', mtimeMs: -1, size: -1, data: null }
  function readSecrets() {
    const file = join(home(), config.masterSecretsPath)
    try {
      const info = statSync(file)
      if (secretsCache.path === file && secretsCache.mtimeMs === info.mtimeMs && secretsCache.size === info.size && secretsCache.data) {
        return secretsCache.data
      }
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const data = parsed && typeof parsed === 'object' ? parsed : {}
      secretsCache = { path: file, mtimeMs: info.mtimeMs, size: info.size, data }
      return data
    } catch {
      secretsCache = { path: file, mtimeMs: -1, size: -1, data: null }
      return {}
    }
  }
  const secretValue = (key) => String(readSecrets()?.[key] || '').trim()
  const masterUin = () => secretValue('master_uin')
  const aliasOf = (umo) => {
    const parts = String(umo || '').split(':')
    return parts[parts.length - 1] || String(umo || '')
  }
  const isMasterUmo = (umo) => {
    const m = masterUin()
    return !isGroupKey(umo) && Boolean(m) && aliasOf(umo) === m
  }
  const addressFor = (umo) => (isGroupKey(umo) ? '大家' : (isMasterUmo(umo) ? config.addressMaster : config.addressContact))
  const safeKey = (umo) => createHash('sha256').update(String(umo || '')).digest('hex').slice(0, 16)
  const fingerprint = (val) => createHash('sha256').update(String(val || '')).digest('hex').slice(0, 8)
  const guardReply = () => {
    const line = GUARD_REPLIES[guardCursor % GUARD_REPLIES.length]
    guardCursor += 1
    return line
  }

  function outboundFriends() {
    const list = Array.isArray(readSecrets()?.outbound_friends) ? readSecrets().outbound_friends : []
    return list.map((entry, idx) => ({
      id: String(entry?.id || `friend${idx + 1}`).trim(),
      uin: String(entry?.uin || '').trim(),
      label: String(entry?.label || '').trim(),
    })).filter((entry) => entry.id && /^\d{5,12}$/.test(entry.uin))
  }

  // ── 脱敏审计（5MB 自动轮转）──────────────────────────────────────────────────
  let auditChain = Promise.resolve()
  let auditDirReady = ''
  let auditCount = 0
  function audit(event, fields = {}) {
    auditChain = auditChain.then(async () => {
      try {
        const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields })
        const file = join(home(), config.auditPath)
        const dir = dirname(file)
        if (auditDirReady !== dir) { await mkdir(dir, { recursive: true }); auditDirReady = dir }
        auditCount += 1
        if (auditCount % 100 === 0) {
          const info = await stat(file).catch(() => null)
          if (info && info.size >= AUDIT_ROTATE_BYTES) {
            await rm(`${file}.old`, { force: true }).catch(() => {})
            await rename(file, `${file}.old`).catch(() => {})
          }
        }
        await appendFile(file, `${line}\n`, 'utf8')
      } catch (err) {
        logger.warn?.('audit write failed: %s', err?.message ?? err)
      }
    })
    return auditChain
  }

  // ── 持久化（sessions / runtime）───────────────────────────────────────────────
  let sessionWrites = Promise.resolve()
  const persistSessions = () => {
    const snap = structuredClone(state.sessions)
    sessionWrites = sessionWrites.catch(() => {}).then(() => atomicWriteJson(sessionsFile(), snap))
    return sessionWrites.catch(() => logger.warn?.('persist sessions failed'))
  }
  const persistRuntime = () => atomicWriteJson(runtimeFile(), state.runtime).catch(() => logger.warn?.('persist runtime failed'))

  // ── 模型解析（配置 + 运行时覆盖）──────────────────────────────────────────────
  function getEffectiveModels() {
    const rt = state.runtime.models || {}
    const priv = rt.private || config.configModels.private
    return {
      private: priv,
      group: rt.group || config.configModels.group || null,
      proactive: rt.proactive || config.configModels.proactive || null,
      compact: rt.compact || config.configModels.compact || null,
    }
  }
  function resolveModelFor(scope) {
    const models = getEffectiveModels()
    return models[scope] || models.private
  }

  // ── 私聊 UMO 续接：无缝继承历史 AstrBot 键，不丢原会话与记忆 ───────────────────
  function resolvePrivateUmo(userId) {
    const id = String(userId || '').trim()
    const suffix = `:${id}`
    let bestKey = ''
    let bestAt = -1
    for (const [key, val] of Object.entries(state.sessions)) {
      if (!isGroupKey(key) && key.endsWith(suffix)) {
        const at = Number(val?.updatedAt || 0)
        if (at >= bestAt) { bestAt = at; bestKey = key }
      }
    }
    if (bestKey) return bestKey
    const fromDb = state.memory?.findExistingUmoByTail(id)
    if (fromDb) return fromDb
    return `qq:private:${id}`
  }

  // ── OneBot 客户端与反向 WS 服务 ───────────────────────────────────────────────
  const onebotHttp = new OneBotHttpClient({
    apiUrl: config.napcatApiUrl,
    getToken: () => secretValue('napcat_http_token'),
  })

  function pauseReply(ms, signal) {
    return new Promise((resolvePromise, reject) => {
      const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new Error('cancelled')) }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolvePromise() }, ms)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
  }

  // ── 记忆操作辅助 ──────────────────────────────────────────────────────────────
  async function ensureMemoryMigrated(umo) {
    if (!state.memory || state.migrated.has(umo)) return
    state.migrated.add(umo)
    try {
      const legacyJson = await loadJson(join(home(), config.memoryDir, `${safeKey(umo)}.json`), null)
      let mdLines = []
      try {
        const md = await readFile(join(home(), config.memoryDir, `${safeKey(umo)}.md`), 'utf8')
        mdLines = String(md || '').split('\n').map((l) => l.replace(/^\s*[-*]\s*/, '').trim()).filter((l) => l && !l.startsWith('#'))
      } catch { /* no legacy md */ }
      if (legacyJson || mdLines.length) state.memory.migrateLegacy(umo, legacyJson, mdLines)
    } catch { /* best effort */ }
  }

  async function readMemory(umo, query = '') {
    if (!state.memory) return ''
    await ensureMemoryMigrated(umo)
    return state.memory.renderAsync(umo, { query, includeRecent: true })
  }

  async function appendMemory(umo, facts, opts = {}) {
    if (!state.memory) return { added: 0, updated: 0, skipped: facts.length, rejected: { 'db-unavailable': facts.length } }
    await ensureMemoryMigrated(umo)
    const result = state.memory.writeFacts(umo, facts, opts)
    if (result.added || result.updated) state.memory.indexEmbeddings(umo, { limit: 10 }).catch(() => {})
    return result
  }

  async function recordMemoryEpisode(umo, role, text, sessionId = null) {
    if (!state.memory) return
    try { state.memory.recordEpisode(umo, role, text, sessionId) } catch { /* ignore */ }
  }

  // ── QZone / 主动私聊 / 表情包工具执行器 ───────────────────────────────────────
  async function postQzone(umo, content) {
    if (!config.qzoneEnabled || !isMasterUmo(umo)) return { ok: false, reason: 'not-allowed' }
    if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
    const rej = qzoneContentRejection(content, { maxChars: config.qzoneMaxChars })
    if (rej) { audit('qzone-rejected', { reason: rej }); return { ok: false, reason: rej } }
    const hash = createHash('sha256').update(String(content).trim()).digest('hex')
    const stateFile = join(home(), config.qzoneStatePath)
    const current = await loadJson(stateFile, {})
    const rate = checkQzoneRate(current, Date.now(), hash, config.qzoneDailyLimit)
    if (!rate.ok) return { ok: false, reason: rate.reason }
    const payload = buildQzonePayload(String(content).trim(), { ugcRight: config.qzoneUgcRight })
    const res = await onebotHttp.call(payload.action, payload.params)
    const parsed = res.ok ? parseQzoneResult({ status: 'ok', retcode: 0, data: res.data }) : { ok: false, reason: res.reason || 'qzone-api' }
    if (!parsed.ok) { audit('qzone-post', { ok: false, reason: parsed.reason }); return parsed }
    await atomicWriteJson(stateFile, commitQzoneRate(current, Date.now(), hash))
    audit('qzone-post', { ok: true, chars: String(content).trim().length, tid: parsed.tid, ugcRight: config.qzoneUgcRight })
    return { ok: true, tid: parsed.tid }
  }

  async function sendPrivate(umo, args = {}) {
    if (!config.privateSendEnabled || !isMasterUmo(umo)) return { ok: false, reason: 'not-allowed' }
    if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
    const friends = outboundFriends()
    if (!friends.length) return { ok: false, reason: 'no-outbound-friends' }
    const requested = String(args?.friend || '').trim()
    const target = requested
      ? friends.find((f) => f.id === requested || f.label === requested)
      : (friends.length === 1 ? friends[0] : null)
    if (!target) return { ok: false, reason: 'friend-not-found' }
    const verdict = guardOutboundImpl(String(args?.text ?? ''), 300)
    if (!verdict.ok) { audit('private-send-blocked', { category: verdict.category }); return { ok: false, reason: verdict.category } }
    const day = new Date().toISOString().slice(0, 10)
    const counterKey = `${target.id}:${day}`
    const count = state.privateSends.get(counterKey) || 0
    if (count >= config.privateSendDailyLimit) return { ok: false, reason: 'daily-limit' }
    const res = await onebotHttp.sendPrivateMsg(target.uin, [{ type: 'text', data: { text: verdict.text } }])
    if (!res.ok) { audit('private-send', { ok: false, friend: target.id, reason: res.reason }); return res }
    state.privateSends.set(counterKey, count + 1)
    if (res.messageId) outboundIds.remember(res.messageId)
    audit('private-send', { ok: true, friend: target.id, chars: verdict.text.length })
    return { ok: true }
  }

  async function loadStickerState() {
    if (state.stickerState) return state.stickerState
    state.stickerState = await loadJson(join(home(), config.stickerStatePath), {})
    return state.stickerState
  }

  async function sendSticker(umo, args = {}) {
    if (!config.stickerEnabled) return { ok: false, reason: 'disabled' }
    if (state.checkpointing.has(umo)) return { ok: false, reason: 'maintenance-turn' }
    const queued = state.pendingFiles.get(umo) || []
    if (queued.length >= 1) return { ok: false, reason: 'already-sent-this-turn' }
    const sState = await loadStickerState()
    const key = safeKey(umo)
    const rate = checkStickerRate(sState[key], Date.now(), { cooldownSec: config.stickerCooldownSec, dailyLimit: config.stickerDailyLimit })
    if (!rate.ok) return { ok: false, reason: rate.reason }

    let picked = null
    if (args?.id && !isGroupKey(umo) && config.stickerCollectEnabled && (config.stickerShareCollected || isMasterUmo(umo))) {
      picked = await collectedStickers.resolve(String(args.id))
      if (!picked) return { ok: false, reason: 'sticker-not-found' }
    } else {
      const tag = sanitizeStickerTag(args?.tag || args?.mood) || STICKER_TAGS[0]
      const root = resolve(home(), config.stickerDir)
      const tagDir = join(root, tag)
      let files = []
      try { files = await readdir(tagDir) } catch { return { ok: false, reason: 'no-stickers' } }
      const chosen = pickSticker(files, { recent: rate.state.recent })
      if (!chosen) return { ok: false, reason: 'no-stickers' }
      const full = join(tagDir, chosen)
      try {
        const actual = await realpath(full)
        const actualRoot = await realpath(root)
        const info = await stat(actual)
        if (!isPathInside(actualRoot, actual) || !info.isFile() || info.size > config.stickerMaxBytes) return { ok: false, reason: 'invalid-sticker' }
        picked = { path: actual, name: chosen, tag }
      } catch { return { ok: false, reason: 'invalid-sticker' } }
    }
    sState[key] = commitStickerRate(sState[key], Date.now(), picked.name)
    await atomicWriteJson(join(home(), config.stickerStatePath), sState).catch(() => {})
    queued.push(picked)
    state.pendingFiles.set(umo, queued)
    return { ok: true, tag: picked.tag }
  }

  // ── DSH Session & Agent 生命周期 ─────────────────────────────────────────────
  async function attachWorkspace(sessionId, cwd) {
    try {
      const reg = optional('workspaceRegistry')
      if (!reg?.create) return
      const ws = await reg.create(cwd, 'QQ Persona')
      ws?.attachSession?.(sessionId)
    } catch { /* ignore */ }
  }

  async function isPersisted(sessionId) {
    try {
      const persistence = optional('sessionPersistence')
      if (persistence?.stat) return Boolean(await persistence.stat(sessionId))
      return false
    } catch { return false }
  }

  function readContextUsage(sessionId) {
    try {
      const session = ctx.sessions?.get?.(sessionId)
      const usage = session?.contextUsage || session?.usage || session?.getContextUsage?.()
      const used = Number(usage?.usedTokens ?? usage?.inputTokens ?? usage?.used)
      return Number.isFinite(used) ? { attached: true, used } : { attached: Boolean(session) }
    } catch { return { attached: false } }
  }

  async function readSessionEvents(sessionId) {
    const live = ctx.sessions?.get?.(sessionId)
    if (live?.snapshotEvents) return live.snapshotEvents()
    if (Array.isArray(live?.events)) return live.events
    return []
  }

  async function lastAssistantText(sessionId, since = 0) {
    const events = await readSessionEvents(sessionId)
    for (let i = events.length - 1; i >= since; i -= 1) {
      if (events[i]?.type === 'assistant/message') {
        const text = textOfAssistantMessage(events[i].data?.message)
        if (text) return text
      }
    }
    return ''
  }

  async function ensurePersonaSession(umo) {
    const existing = state.sessions[umo]?.sessionId
    if (existing && !existing.startsWith('qq:v1:')) return existing
    const sessionId = `session-${randomUUID()}`
    state.sessions[umo] = { sessionId, cwd: personaCwd, updatedAt: Date.now() }
    await persistSessions()
    return sessionId
  }

  function personaSetup(umo) {
    return async (agentCtx) => {
      const text = await buildSystemPrompt({
        umo,
        config,
        deps: { templatesDir: TEMPLATES_DIR, dshHome: home(), addressFor, isMasterUmo },
      })
      agentCtx.systemPrompt?.section?.({
        name: 'qq:persona',
        order: 0,
        complete: true,
        interpolate: false,
        text,
      })
      registerPersonaTools(agentCtx, umo, {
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
        reminderStore: state.reminders,
      })
      agentCtx.tools?.restrict?.({ allow: [] })
    }
  }

  async function ensurePersonaAgent(umo, sessionId) {
    if (state.restoring.has(sessionId)) return state.restoring.get(sessionId)
    const scope = isGroupKey(umo) ? 'group' : 'private'
    const desired = resolveModelFor(scope)
    const desiredKey = `${desired.provider}/${desired.model}`
    const restore = (async () => {
      const live = ctx.agents.get?.(sessionId)
      if (live) {
        const prevModel = state.agentModels.get(live)
        let recreated = false
        if (prevModel && prevModel !== desiredKey && live.status !== 'running') {
          if (typeof live.setModel === 'function') {
            try {
              await live.setModel(desired)
              state.agentModels.set(live, desiredKey)
            } catch { /* fall back to dispose */ }
          }
          if (state.agentModels.get(live) !== desiredKey) {
            if (typeof ctx.agents.dispose === 'function') {
              try { await ctx.agents.dispose(sessionId); recreated = true } catch { /* ignore */ }
            } else if (typeof live.dispose === 'function') {
              try { await live.dispose(); recreated = true } catch { /* ignore */ }
            }
          }
        }
        if (!recreated) {
          if (!state.personaAgents.has(live)) {
            await live.whenIdle()
            if (!live.ctx?.tools?.register || !live.ctx?.systemPrompt?.section) throw new Error('live persona scope unavailable')
            await personaSetup(umo)(live.ctx)
            state.personaAgents.add(live)
            state.agentModels.set(live, desiredKey)
          }
          return live
        }
      }
      await mkdir(personaCwd, { recursive: true })
      const persisted = await isPersisted(sessionId)
      if (!persisted && isGroupKey(umo) && state.sessions[umo]) state.sessions[umo].recallKeys = []
      const handle = persisted
        ? await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: desired, setup: personaSetup(umo) })
        : await ctx.agents.create({ sessionId, meta: { cwd: personaCwd }, agentOptions: desired, setup: personaSetup(umo) })
      await attachWorkspace(sessionId, personaCwd)
      const agent = handle?.agent ?? handle
      state.personaAgents.add(agent)
      state.agentModels.set(agent, desiredKey)
      return agent
    })().finally(() => state.restoring.delete(sessionId))
    state.restoring.set(sessionId, restore)
    return restore
  }

  function canMaintainPersona(umo) {
    const mapping = state.sessions[umo]
    if (!mapping?.sessionId?.startsWith('session-') || mapping.cwd !== personaCwd) return false
    if (isGroupKey(umo)) return config.allowGroup && Boolean(state.groupMemory) && [...config.allowGroups].some((id) => groupKey(id) === umo)
    const id = aliasOf(umo)
    return config.allowPrivate && Boolean(state.memory) && (isMasterUmo(umo) || config.allowUsers.has(id))
  }

  const maintenance = new ContextMaintenanceManager({
    state,
    config,
    isStopping: () => stopping,
    canMaintainPersona,
    readContextUsage,
    getAgent: (id) => ctx.agents.get?.(id),
    ensurePersonaAgent,
    getCommandsService: () => commandsService ?? optional('commands'),
    readRecoveryTemplate: (inGroup) => readPersonaTemplate({
      templatesDir: TEMPLATES_DIR,
      dshHome: home(),
      filename: inGroup ? 'group-recovery.md' : 'recovery.md',
      customPath: inGroup ? '' : config.recoveryTemplatePath,
    }),
    persistSessions,
    pendingReply,
    audit,
    safeKey,
  })

  function pruneLastStickerImages(now = Date.now()) {
    for (const [key, entry] of lastStickerImages) {
      if (!entry || now - (entry.at || 0) >= LAST_STICKER_TTL_MS) lastStickerImages.delete(key)
    }
  }

  // ── 统一入站回合执行（文本 / 图片 / 戳一戳）───────────────────────────────────
  async function handlePersonaTurn({ umo, text, senderId, chatType, groupId = '', groupContext = [], images = [], isPoke = false }) {
    if (stopping || state.runtime.panic) return
    const receivedAt = Date.now()
    const requestId = randomUUID()
    state.inboundPending.set(umo, (state.inboundPending.get(umo) || 0) + 1)
    maintenance.cancelIdle(umo)
    try {
      if (chatType === 'private') {
        try { await proactiveChat?.inbound(umo) } catch { audit('proactive-state-failed', {}) }
      }
      await serializeContact(state.contactQueues, umo, async () => {
        if (stopping || state.runtime.panic) return
        const sessionId = await ensurePersonaSession(umo)
        const agent = await ensurePersonaAgent(umo, sessionId)
        if (!agent) return
        await agent.whenIdle()
        if (stopping || state.runtime.panic) return
        await maintenance.maybeCompact(umo, sessionId, agent)
        if (stopping || state.runtime.panic) return

        pendingReply.delete(umo)
        state.pendingFiles.delete(umo)
        if (!isPoke) state.lastText.set(umo, text)
        if (!isGroupKey(umo) && !isPoke && text) await recordMemoryEpisode(umo, 'user', text, sessionId)
        const memberKey = isGroupKey(umo) ? groupMemberKey(groupId, senderId) : ''
        if (memberKey) state.groupMembers.set(umo, memberKey)

        const recall = await buildTurnNotes({
          umo,
          query: text,
          memberKey,
          mapping: state.sessions[umo],
          memory: state.memory,
          groupMemory: state.groupMemory,
          readSelfStateFn: () => readSelfState({
            memoryStore: state.memory,
            dshHome: home(),
            selfModelPath: config.selfModelPath,
            journalPublishState: config.journalPublishState,
          }),
          proactiveNotice: proactiveChat?.notice(umo) || null,
          memoryPromptChars: config.memoryPromptChars,
          ensureMemoryMigrated,
        })

        let envelope
        const stamp = formatBeijingTime(receivedAt)
        const timeSuffix = stamp ? ` ｜ ${stamp}` : ''
        if (isPoke) {
          envelope = recall.text + (isGroupKey(umo)
            ? `[QQ 群聊] ${groupSpeaker(groupId, senderId)} 戳了戳你。${timeSuffix}\n提示：对方只是轻轻戳了你一下，自然简短回应一句或发个表情包即可。`
            : `[QQ 私聊] ${addressFor(umo)} 戳了戳你。${timeSuffix}\n提示：对方只是轻轻戳了你一下，自然简短回应一句或发个表情包即可。`)
        } else {
          envelope = recall.text + (isGroupKey(umo)
            ? groupEnvelope({ groupId, senderId, text, context: groupContext, contextEnabled: config.groupContextEnabled, now: receivedAt })
            : buildEnvelope({ text, chatType, address: addressFor(umo), now: receivedAt }))
        }

        const prepared = await prepareInboundContent(envelope, images, {
          mediaDir: resolve(home(), config.inboundMediaDir),
          maxCount: config.inboundImageMaxCount,
          maxBytes: config.inboundImageMaxBytes,
          attachmentStore,
          onebotHttp,
          enablePythonPreview: config.enablePythonPreview,
          logger,
        })
        const content = prepared.content
        let availableImages = prepared.images
        const intent = isPoke ? '' : collectionIntent(text)
        if (config.stickerCollectEnabled && senderId === masterUin() && isMasterUmo(umo)) {
          pruneLastStickerImages()
          if (availableImages.length) {
            lastStickerImages.set(umo, { images: availableImages, at: Date.now() })
          } else if (intent && Date.now() - (lastStickerImages.get(umo)?.at || 0) < LAST_STICKER_TTL_MS) {
            availableImages = lastStickerImages.get(umo).images
            for (const img of availableImages) if (img.part) content.push(img.part)
            content[0].text += '\n【最近一次主人发来的图片】\n' + availableImages.map((img) => `image_id: ${img.id}（${img.attached ? '画面已提供' : '画面不可用'}）`).join('\n')
          }
          if (intent === 'block' && availableImages.length) {
            try { await collectedStickers.block(availableImages); audit('sticker-uncollect', { ok: true, count: availableImages.length }) }
            catch { availableImages = []; audit('sticker-uncollect', { ok: false }) }
          }
        }
        stickerTurns.set(umo, { senderId, chatType, images: availableImages, intent })
        state.journalRecallTurns.set(umo, { senderId, chatType, used: false })
        const eventStart = (await readSessionEvents(sessionId)).length

        const delivery = new ReplyDelivery({
          write: async (bubble) => {
            const res = await onebotHttp.sendText({ chatType, userId: senderId, groupId, text: bubble })
            if (!res.ok) throw new Error(res.reason || 'send-failed')
            if (res.messageId) outboundIds.remember(res.messageId)
          },
          isOpen: () => !stopping && !state.runtime.panic,
          pause: pauseReply,
          minMs: config.replyPauseMinMs,
          maxMs: config.replyPauseMaxMs,
          onFirst: () => audit('reply-first', { umo: safeKey(umo), requestId, elapsedMs: Date.now() - receivedAt }),
          onError: () => audit('reply-write-failed', { umo: safeKey(umo), requestId }),
        })
        state.replyDeliveries.set(umo, delivery)

        try {
          agent.followup(createUserMessage(content))
          state.sessions[umo].recallKeys = recall.recallKeys
          state.sessions[umo].selfStateKey = recall.selfStateKey
          if (recall.proactiveNoticeId) state.sessions[umo].proactiveNoticeId = recall.proactiveNoticeId
          try { await agent.whenIdle() } catch { /* ignore */ }

          let replies = pendingReply.get(umo)
          pendingReply.delete(umo)
          if (!replies?.length && !state.runtime.panic) {
            const fallback = await lastAssistantText(sessionId, eventStart)
            const checked = fallback ? replyMessages({ text: fallback }) : null
            if (checked?.ok) { replies = checked.messages; delivery.enqueue(replies) }
          }
          if (replies?.length) {
            await delivery.drain()
            const sent = delivery.sent
            if (sent.length) {
              if (!isGroupKey(umo)) await recordMemoryEpisode(umo, 'assistant', sent.join('\n'), sessionId)
              if (chatType === 'private') {
                try { await proactiveChat?.replied(umo) } catch { audit('proactive-state-failed', {}) }
              }
            }
            audit('outbound', { umo: safeKey(umo), requestId, chunks: sent.length, chars: sent.join('\n').length, elapsedMs: Date.now() - receivedAt })
          } else {
            audit('outbound-empty', { umo: safeKey(umo), requestId })
          }

          const stickers = state.pendingFiles.get(umo) || []
          state.pendingFiles.delete(umo)
          for (const item of stickers.slice(0, 1)) {
            if (stopping || state.runtime.panic) break
            const res = await onebotHttp.sendLocalImage({ chatType, userId: senderId, groupId, filePath: item.path })
            if (res.ok && res.messageId) outboundIds.remember(res.messageId)
            audit('outbound-sticker', { umo: safeKey(umo), ok: res.ok, tag: item.tag, name: item.name })
          }

          const mapping = state.sessions[umo]
          mapping.totalTurns = (mapping.totalTurns || 0) + 1
          mapping.turnsSinceCompact = (mapping.turnsSinceCompact || 0) + 1
          mapping.updatedAt = Date.now()
          await persistSessions()
        } finally {
          await delivery.drain().catch(() => {})
          delivery.close()
          state.replyDeliveries.delete(umo)
          pendingReply.delete(umo)
          state.pendingFiles.delete(umo)
          state.journalRecallTurns.delete(umo)
          stickerTurns.delete(umo)
          if (isGroupKey(umo)) state.groupMembers.delete(umo)
        }
      })
    } catch (err) {
      logger.warn?.('persona turn failed: %s', err?.message ?? err)
      audit('persona-turn-failed', { umo: safeKey(umo) })
    } finally {
      const rem = (state.inboundPending.get(umo) || 1) - 1
      if (rem > 0) state.inboundPending.set(umo, rem)
      else { state.inboundPending.delete(umo); maintenance.scheduleIdle(umo) }
    }
  }

  // ── OneBot 事件分发（消息 + 戳一戳 + 主人控制命令）──────────────────────────────
  async function handleOneBotEvent(payload) {
    if (stopping || !payload || typeof payload !== 'object') return
    const selfId = String(payload.self_id || wsServer.selfId || secretValue('bot_uin') || '').trim()

    // 1) 戳一戳事件（notify / poke）
    if (payload.post_type === 'notice' && payload.notice_type === 'notify' && payload.sub_type === 'poke') {
      if (!config.pokeEnabled || state.runtime.panic) return
      const targetId = String(payload.target_id || '').trim()
      const senderId = String(payload.user_id || '').trim()
      if (!selfId || targetId !== selfId || senderId === selfId || !/^\d{5,12}$/.test(senderId)) return
      const groupId = payload.group_id ? String(payload.group_id).trim() : ''
      const chatType = groupId ? 'group' : 'private'
      if (chatType === 'group') {
        if (!config.allowGroup || !config.allowGroups.has(groupId) || !state.groupMemory) return
      } else {
        const isMaster = Boolean(masterUin()) && senderId === masterUin()
        if (!config.allowPrivate || (!isMaster && !config.allowUsers.has(senderId))) return
      }
      const umo = chatType === 'group' ? groupKey(groupId) : resolvePrivateUmo(senderId)
      const now = Date.now()
      const last = pokeCooldowns.get(umo) || 0
      if (now - last < config.pokeCooldownSec * 1000) return
      pokeCooldowns.set(umo, now)
      audit('inbound-poke', { umo: safeKey(umo), chatType, senderFp: fingerprint(senderId) })
      await handlePersonaTurn({ umo, text: '', senderId, chatType, groupId, isPoke: true })
      return
    }

    if (payload.post_type !== 'message') return
    const chatType = payload.message_type === 'group' ? 'group' : (payload.message_type === 'private' ? 'private' : '')
    if (!chatType) return
    const senderId = String(payload.user_id || payload.sender?.user_id || '').trim()
    if (!/^\d{5,12}$/.test(senderId) || (selfId && senderId === selfId)) return
    const segments = parseOneBotSegments(payload.message ?? payload.raw_message)
    const messageId = payload.message_id != null ? String(payload.message_id) : ''

    // 2) 私聊分支（含主人控制命令）
    if (chatType === 'private') {
      const isMaster = Boolean(masterUin()) && senderId === masterUin()
      if (!config.allowPrivate) return
      if (!isMaster && !config.allowUsers.has(senderId)) {
        audit('inbound-rejected', { reason: 'not-allowlisted', senderFp: fingerprint(senderId) })
        return
      }
      const umo = resolvePrivateUmo(senderId)

      // 主人控制指令在传输层直通拦截，不受 panic 阻断，不进入会话历史与记忆。
      if (isMaster) {
        const parsedCmd = parseMasterCommand(segments.text)
        if (parsedCmd) {
          audit('master-command', { command: parsedCmd.name })
          const reply = await executeMasterCommand(parsedCmd, {
            umo,
            getStatusSnapshot: async (targetUmo) => {
              const qq = await onebotHttp.getStatus()
              const mapping = state.sessions[targetUmo] || {}
              const usage = mapping.sessionId ? readContextUsage(mapping.sessionId) : {}
              return {
                panic: state.runtime.panic,
                wsConnected: wsServer.connected,
                qqOnline: qq.ok ? qq.online : null,
                totalTurns: mapping.totalTurns || 0,
                turnsSinceCompact: mapping.turnsSinceCompact || 0,
                usedTokens: usage.used ?? null,
                compactStatus: state.contextHealth.status,
                memoryReady: Boolean(state.memory),
                groupMemoryReady: Boolean(state.groupMemory),
              }
            },
            stopActive: async () => {
              let count = 0
              for (const key of [...state.contextJobs.keys()]) if (maintenance.cancelIdle(key, true)) count += 1
              for (const delivery of state.replyDeliveries.values()) { delivery.close(); count += 1 }
              for (const mapping of Object.values(state.sessions)) {
                const live = mapping?.sessionId ? ctx.agents.get?.(mapping.sessionId) : null
                if (live?.status === 'running') {
                  try { Promise.resolve(live.cancel?.({ kind: 'user' })).catch(() => {}); count += 1 } catch { /* ignore */ }
                }
              }
              return count
            },
            setPanic: async (enabled) => {
              state.runtime.panic = Boolean(enabled)
              await persistRuntime()
              audit('panic-toggle', { panic: state.runtime.panic })
            },
            getModels: getEffectiveModels,
            setModelOverride: async (scope, spec) => {
              state.runtime.models = state.runtime.models || {}
              if (scope === 'all') {
                state.runtime.models.private = spec
                delete state.runtime.models.group
                delete state.runtime.models.proactive
                delete state.runtime.models.compact
              } else {
                state.runtime.models[scope] = spec
              }
              await persistRuntime()
            },
            resetModelOverrides: async (scope) => {
              state.runtime.models = state.runtime.models || {}
              if (scope === 'all') state.runtime.models = {}
              else delete state.runtime.models[scope]
              await persistRuntime()
            },
            compactMaster: async (targetUmo) => serializeContact(state.contactQueues, targetUmo, async () => {
              const sessionId = state.sessions[targetUmo]?.sessionId
              if (!sessionId) return { ok: false, reason: 'no-session' }
              const agent = await ensurePersonaAgent(targetUmo, sessionId)
              if (!agent) return { ok: false, reason: 'agent-unavailable' }
              await agent.whenIdle()
              return maintenance.maybeCompact(targetUmo, sessionId, agent, { force: true })
            }),
            manageReminders: config.remindersEnabled && state.reminders ? {
              list: async (targetUmo) => state.reminders.list({ umo: targetUmo, includeDone: false }),
              cancel: async (targetUmo, id) => state.reminders.cancel(id, { umo: targetUmo }),
              clear: async (targetUmo) => state.reminders.clearPending({ umo: targetUmo }),
            } : null,
          })
          const sent = await onebotHttp.sendPrivateMsg(senderId, [{ type: 'text', data: { text: reply } }])
          if (sent.ok && sent.messageId) outboundIds.remember(sent.messageId)
          return
        }
      }

      if (state.runtime.panic) return
      if (segments.hasUnsupportedMedia && !segments.text && !segments.images.length) {
        await onebotHttp.sendPrivateMsg(senderId, [{ type: 'text', data: { text: '我这边只看文字和图片，文件、语音或视频先不收。' } }])
        return
      }
      if (!segments.text && !segments.images.length) return
      audit('inbound', { umo: safeKey(umo), chatType: 'private', master: isMaster, senderFp: fingerprint(senderId), chars: segments.text.length, images: segments.images.length })
      await handlePersonaTurn({ umo, text: segments.text, senderId, chatType: 'private', images: segments.images })
      return
    }

    // 3) 群聊分支
    const groupId = String(payload.group_id || '').trim()
    if (!config.allowGroup || !config.allowGroups.has(groupId) || !state.groupMemory || state.runtime.panic) return
    let replySenderId = ''
    if (segments.replyIds.length) {
      const quoted = await onebotHttp.getMsg(segments.replyIds[0])
      if (quoted?.sender?.user_id != null) replySenderId = String(quoted.sender.user_id)
    }
    const trigger = detectGroupTrigger({
      segments,
      selfId,
      senderId,
      groupNames: config.groupNames,
      replySenderId,
      outboundIds,
    })
    const context = groupBuffer.observe(groupId, senderId, segments.text, messageId, {
      triggered: Boolean(trigger),
      enabled: config.groupContextEnabled,
    })
    if (!trigger || context === null) return
    if (!segments.text && !segments.images.length) return
    const umo = groupKey(groupId)
    if ((groupPending.get(umo) || 0) >= GROUP_LIMITS.maxPending) return
    audit('inbound', { umo: safeKey(umo), chatType: 'group', trigger, senderFp: fingerprint(senderId), chars: segments.text.length, images: segments.images.length })
    groupPending.set(umo, (groupPending.get(umo) || 0) + 1)
    try {
      await handlePersonaTurn({ umo, text: segments.text, senderId, chatType: 'group', groupId, groupContext: context, images: segments.images })
    } finally {
      const rem = (groupPending.get(umo) || 1) - 1
      if (rem > 0) groupPending.set(umo, rem)
      else groupPending.delete(umo)
    }
  }

  const wsServer = new OneBotReverseWsServer({
    host: config.wsHost,
    port: config.wsPort,
    path: config.wsPath,
    getTokens: () => [secretValue('napcat_ws_token'), secretValue('napcat_http_token')].filter(Boolean),
    onEvent: (event) => handleOneBotEvent(event),
    logger,
  })

  // ── 主动找主人开聊调度 ────────────────────────────────────────────────────────
  async function scheduleProactiveChat() {
    if (!config.proactive.enabled || stopping) return
    const file = join(dataDir(), 'proactive-state.json')
    const stored = await loadJson(file, {})
    proactiveChat = new ProactiveChat({
      config: config.proactive,
      stored,
      isMaster: isMasterUmo,
      isBusy: (umo) => state.runtime.panic || state.contactQueues.has(umo) || state.checkpointing.has(umo),
      withContact: (umo, run) => serializeContact(state.contactQueues, umo, run),
      pause: pauseReply,
      audit,
      ready: async () => {
        if (state.runtime.panic || !optional('llm')?.stream || !state.memory) return false
        const status = await onebotHttp.getStatus()
        return status.ok && status.online
      },
      save: (snapshot) => atomicWriteJson(file, snapshot),
      decide: async (umo, now, signal) => {
        const llm = optional('llm')
        if (!llm?.stream || !state.memory) return { ok: false, reason: 'service-unavailable' }
        const card = await readSelfCard({ dshHome: home(), selfCardPath: config.selfCardPath, personaName: config.personaName })
        const selfState = await readSelfState({ memoryStore: state.memory, dshHome: home(), selfModelPath: config.selfModelPath, journalPublishState: config.journalPublishState })
        const memory = state.memory.render(umo, { includeRecent: true, maxChars: 1400 })
        const modelSpec = resolveModelFor('proactive')
        return decideProactive(llm, {
          provider: modelSpec.provider,
          model: modelSpec.model,
          card,
          state: selfState,
          memory: escapeNotes(memory),
          address: addressFor(umo),
          now,
          signal,
        })
      },
      deliver: async (umo, text, signal) => {
        if (!isMasterUmo(umo) || state.runtime.panic) return { ok: false, reason: 'master-only' }
        const res = await onebotHttp.sendPrivateMsg(masterUin(), [{ type: 'text', data: { text } }], signal)
        if (res.ok && res.messageId) outboundIds.remember(res.messageId)
        return res
      },
      record: (umo, text) => recordMemoryEpisode(umo, 'assistant', text, state.sessions[umo]?.sessionId),
    })
    proactiveTimer = setInterval(() => { proactiveChat.tick() }, 5 * 60_000)
    proactiveTimer.unref?.()
    if (stopping) { clearInterval(proactiveTimer); proactiveChat.stop() }
  }

  async function scheduleReminders() {
    if (!config.remindersEnabled || stopping) return
    const file = join(dataDir(), 'reminders.json')
    const stored = await loadJson(file, { version: 1, items: [] })
    state.reminders = new ReminderStore({
      stored,
      save: (snapshot) => atomicWriteJson(file, snapshot),
    })
    reminderScheduler = new ReminderScheduler({
      store: state.reminders,
      isMaster: isMasterUmo,
      isPanic: () => state.runtime.panic,
      isBusy: (umo) => state.contactQueues.has(umo) || state.checkpointing.has(umo),
      withContact: (umo, run) => serializeContact(state.contactQueues, umo, run),
      pause: pauseReply,
      audit,
      ready: async () => {
        if (state.runtime.panic) return false
        const status = await onebotHttp.getStatus()
        return status.ok && status.online
      },
      compose: async (reminder, now, signal) => {
        const llm = optional('llm')
        if (!llm?.stream) return { ok: false, reason: 'llm-unavailable' }
        const card = await readSelfCard({ dshHome: home(), selfCardPath: config.selfCardPath, personaName: config.personaName })
        const selfState = await readSelfState({ memoryStore: state.memory, dshHome: home(), selfModelPath: config.selfModelPath, journalPublishState: config.journalPublishState })
        const modelSpec = resolveModelFor('proactive')
        return composeReminderMessage(llm, {
          provider: modelSpec.provider,
          model: modelSpec.model,
          card,
          state: selfState,
          reminder,
          address: addressFor(reminder.umo),
          now,
          signal,
        })
      },
      deliver: async (umo, text, signal) => {
        if (!isMasterUmo(umo) || state.runtime.panic) return { ok: false, reason: 'master-only' }
        const res = await onebotHttp.sendPrivateMsg(masterUin(), [{ type: 'text', data: { text } }], signal)
        if (res.ok && res.messageId) outboundIds.remember(res.messageId)
        return res
      },
      record: (umo, text) => recordMemoryEpisode(umo, 'assistant', text, state.sessions[umo]?.sessionId),
    })
    reminderTimer = setInterval(() => { reminderScheduler.tick().catch(() => {}) }, config.reminderTickMs)
    reminderTimer.unref?.()
    if (stopping) { clearInterval(reminderTimer); reminderScheduler.stop() }
  }

  // ── 启动初始化 ───────────────────────────────────────────────────────────────
  const init = (async () => {
    await mkdir(dataDir(), { recursive: true })
    state.sessions = await loadJson(sessionsFile(), {})
    const rt = await loadJson(runtimeFile(), {})
    state.runtime = {
      panic: rt?.panic === true,
      models: rt?.models && typeof rt.models === 'object' ? rt.models : {},
    }
    const embedder = createHttpEmbedder({
      apiUrl: config.embeddingApiUrl,
      model: config.embeddingModel,
      apiKey: secretValue('embedding_api_key'),
      timeoutMs: config.embeddingTimeoutMs,
    })
    try {
      const { MemoryStore } = await import('./memory.js')
      state.memory = new MemoryStore({
        dbPath: resolve(home(), config.memoryDbPath),
        logger,
        recentDays: config.memoryRecentDays,
        recentLimit: config.memoryRecentLimit,
        maxRenderChars: config.memoryRenderChars,
        recentRenderLimit: config.memoryRecentRenderLimit,
        embedder,
      }).open()
    } catch (err) {
      state.memory = null
      logger.warn?.('memory db unavailable: %s', err?.message ?? err)
    }
    if (config.allowGroup) {
      try {
        const { MemoryStore } = await import('./memory.js')
        state.groupMemory = new MemoryStore({
          dbPath: join(home(), 'qq-bridge', 'groups', 'memory.sqlite'),
          logger,
          recentDays: config.memoryRecentDays,
          recentLimit: 24,
          maxRenderChars: GROUP_LIMITS.summaryChars,
        }).open()
      } catch (err) {
        state.groupMemory = null
        logger.warn?.('group memory unavailable: %s', err?.message ?? err)
      }
    }
    maintenance.scheduleNightly({
      onStartupCleanup: () => cleanupInboundMedia(resolve(home(), config.inboundMediaDir), { maxAgeMs: INBOUND_MEDIA_MAX_AGE_MS, logger }),
      onRun: () => {
        for (const [label, store] of [['memory', state.memory], ['group memory', state.groupMemory]]) {
          if (!store) continue
          try { logger.info?.(`${label} maintenance: %j`, store.maintenance()) } catch (err) { logger.warn?.(`${label} maintenance failed: %s`, err?.message ?? err) }
        }
        pruneLastStickerImages()
        cleanupInboundMedia(resolve(home(), config.inboundMediaDir), { maxAgeMs: INBOUND_MEDIA_MAX_AGE_MS, logger }).catch(() => {})
      },
    })
    for (const umo of Object.keys(state.sessions)) maintenance.scheduleIdle(umo)
    await scheduleProactiveChat()
    await scheduleReminders()
    await wsServer.start()
    logger.info?.('dsh-qq-persona: OneBot WS listening on ws://%s:%d%s', config.wsHost, wsServer.address?.port ?? config.wsPort, config.wsPath)
  })()

  // ── 轻量本地 /health 巡检与 Web Dashboard 接口 ───────────────────────────────
  const handleDashboard = createDashboardHandler({
    getOverview: async () => {
      const selfState = await readSelfState({
        memoryStore: state.memory,
        dshHome: home(),
        selfModelPath: config.selfModelPath,
        journalPublishState: config.journalPublishState,
      }).catch(() => ({}))
      return {
        plugin: name,
        version: pluginVersion(),
        panic: state.runtime.panic,
        onebot: {
          connected: wsServer.connected,
          selfId: wsServer.selfId || null,
          lastHeartbeatAt: wsServer.lastHeartbeatAt || null,
        },
        models: getEffectiveModels(),
        memoryReady: Boolean(state.memory),
        groupMemoryReady: Boolean(state.groupMemory),
        contextMaintenance: {
          ...state.contextHealth,
          enabled: config.contextAutoCompact,
          activeJobs: state.contextJobs.size,
        },
        proactive: { ...config.proactive, status: proactiveChat?.status || 'idle' },
        reminders: { enabled: config.remindersEnabled, pendingCount: state.reminders ? state.reminders.list({ includeDone: false }).length : 0 },
        poke: { enabled: config.pokeEnabled, cooldownSec: config.pokeCooldownSec },
        selfState,
      }
    },
    setPanic: async (enabled) => {
      state.runtime.panic = Boolean(enabled)
      await persistRuntime()
      audit('panic-toggle', { panic: state.runtime.panic, source: 'dashboard' })
    },
    setModelOverride: async (scope, spec) => {
      state.runtime.models = state.runtime.models || {}
      if (scope === 'all') {
        state.runtime.models.private = spec
        delete state.runtime.models.group
        delete state.runtime.models.proactive
        delete state.runtime.models.compact
      } else {
        state.runtime.models[scope] = spec
      }
      await persistRuntime()
      audit('model-override', { scope, spec, source: 'dashboard' })
    },
    resetModelOverrides: async (scope) => {
      state.runtime.models = state.runtime.models || {}
      if (scope === 'all') state.runtime.models = {}
      else delete state.runtime.models[scope]
      await persistRuntime()
      audit('model-reset', { scope, source: 'dashboard' })
    },
    getMasterUmo: () => {
      const m = masterUin()
      return m ? resolvePrivateUmo(m) : ''
    },
    getReminderStore: () => state.reminders,
    getMemoryStore: () => state.memory,
    getGroupMemoryStore: () => state.groupMemory,
    getStickerLibrary: () => collectedStickers,
    getAuditPath: () => join(home(), config.auditPath),
  })

  const healthServer = createServer(async (req, res) => {
    try {
      await init
      if (stopping) { json(res, 503, { ok: false, error: 'reloading' }); return }
      const url = new URL(req.url || '/', `http://${config.healthHost}:${config.healthPort}`)
      if (config.dashboardEnabled && await handleDashboard(req, res, url)) return
      if (req.method === 'GET' && url.pathname === '/health') {
        json(res, 200, {
          ok: true,
          plugin: name,
          version: pluginVersion(),
          host: config.healthHost,
          port: healthServer.address()?.port ?? config.healthPort,
          capabilities: CAPABILITIES,
          panic: state.runtime.panic,
          onebot: {
            wsHost: config.wsHost,
            wsPort: wsServer.address?.port ?? config.wsPort,
            wsPath: config.wsPath,
            apiUrl: config.napcatApiUrl,
            connected: wsServer.connected,
            selfId: wsServer.selfId || null,
            lastHeartbeatAt: wsServer.lastHeartbeatAt || null,
          },
          models: getEffectiveModels(),
          memoryReady: Boolean(state.memory),
          embeddingEnabled: Boolean(config.embeddingApiUrl && config.embeddingModel),
          contextMaintenance: {
            ...state.contextHealth,
            enabled: config.contextAutoCompact,
            nativeServiceAvailable: Boolean((commandsService ?? optional('commands'))?.execute),
            maxTokens: config.contextMaxTokens,
            maxTurns: config.contextMaxTurns,
            idleMs: config.contextIdleMs,
            idleThresholdRatio: 0.8,
            activeJobs: state.contextJobs.size,
          },
          replies: { maxMessages: 3, pauseMinMs: config.replyPauseMinMs, pauseMaxMs: config.replyPauseMaxMs, earlyValidated: true },
          journal: { enabled: config.journalEnabled, selfWrite: config.journalEnabled && config.journalSelfWrite },
          journalRecall: { enabled: config.journalRecallEnabled, scope: 'master-private', ...JOURNAL_RECALL_LIMITS, maxCallsPerTurn: 1, proactive: false },
          groupChat: { enabled: config.allowGroup, allowlistedGroups: config.allowGroups.size, triggers: ['mention', 'reply', 'name'], contextEnabled: config.groupContextEnabled, memberMemory: true, stickers: config.stickerEnabled, ...GROUP_LIMITS, memoryReady: Boolean(state.groupMemory), privateMemoryAccess: false, proactive: false },
          stickerCollection: { enabled: config.stickerCollectEnabled, shareWithAllowedContacts: config.stickerShareCollected, maxItems: 200, maxBytes: 50 * 1024 * 1024, maxImageBytes: 5 * 1024 * 1024 },
          proactive: { ...config.proactive, timeZone: 'Asia/Shanghai', status: proactiveChat?.status || 'idle', modelServiceAvailable: Boolean(optional('llm')?.stream) },
          reminders: { enabled: config.remindersEnabled, pendingCount: state.reminders ? state.reminders.list({ includeDone: false }).length : 0 },
          poke: { enabled: config.pokeEnabled, cooldownSec: config.pokeCooldownSec },
        })
        return
      }
      json(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      logger.error?.('health request failed: %s', err?.message ?? err)
      if (!res.headersSent) json(res, 500, { ok: false, error: String(err?.message ?? err) })
    }
  })

  healthServer.listen(config.healthPort, config.healthHost, () => {
    const port = healthServer.address()?.port ?? config.healthPort
    logger.info?.('dsh-qq-persona: health listening on http://%s:%d/health', config.healthHost, port)
  })
  healthServer.on('error', (err) => logger.error?.('health listen failed: %s', err?.message ?? err))

  ctx.effect(() => async () => {
    stopping = true
    maintenance.stopAll()
    for (const delivery of state.replyDeliveries.values()) delivery.close()
    if (proactiveTimer) { clearInterval(proactiveTimer); proactiveTimer = null }
    proactiveChat?.stop()
    if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null }
    reminderScheduler?.stop()
    await wsServer.stop()
    Promise.allSettled([...state.contactQueues.values(), ...state.contextTasks]).then(() => {
      try { state.memory?.close() } catch { /* ignore */ }
      try { state.groupMemory?.close() } catch { /* ignore */ }
    })
    const closed = new Promise((resolvePromise) => healthServer.close(() => resolvePromise()))
    healthServer.closeAllConnections?.()
    await Promise.race([closed, new Promise((resolvePromise) => setTimeout(resolvePromise, 1500))])
  }, 'dsh-qq-persona: stop OneBot WS and health server')

  return { ready: init, wsServer, healthServer }
}
