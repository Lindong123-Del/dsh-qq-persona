// dsh-qq-persona 本地 Web 控制台（零外部依赖，仅限回环地址 127.0.0.1 / localhost）。
//
// 安全防线：
//   - Host 头白名单校验，防止 DNS Rebinding；
//   - 所有写接口（POST / PATCH / DELETE）强制校验自定义头 X-DSH-Dashboard: 1 与回环 Origin，防跨站 CSRF；
//   - 表情包图片经 StickerLibrary.resolve 校验路径与 sha256 哈希，杜绝路径穿越。

import { readFile } from 'node:fs/promises'
import { parseModelSpec } from './commands.js'
import { isLoopbackHttpUrl } from './qzone.js'
import { STICKER_TAGS } from './stickers.js'

const MAX_BODY_BYTES = 64 * 1024
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

export function isLoopbackHostHeader(host) {
  return LOOPBACK_HOST_RE.test(String(host || '').trim())
}

export function checkWriteGuard(req) {
  if (!isLoopbackHostHeader(req.headers?.host)) return { ok: false, status: 403, error: 'non-loopback-host' }
  if (String(req.headers?.['x-dsh-dashboard'] || '') !== '1') {
    return { ok: false, status: 403, error: 'missing-dashboard-header' }
  }
  const origin = req.headers?.origin
  if (origin && !isLoopbackHttpUrl(origin)) {
    return { ok: false, status: 403, error: 'invalid-origin' }
  }
  return { ok: true }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(payload)
}

function sendHtml(res, html) {
  const buf = Buffer.from(html, 'utf8')
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(buf)
}

async function readJsonBody(req) {
  let total = 0
  const chunks = []
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('body-too-large'), { status: 413 })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid-json'), { status: 400 })
  }
}

async function readTailNdjson(filePath, limit = 80) {
  try {
    const raw = await readFile(filePath, 'utf8')
    const lines = raw.trim().split(/\r?\n/).filter(Boolean)
    return lines.slice(-Math.max(1, Math.min(200, limit))).reverse().map((line) => {
      try { return JSON.parse(line) } catch { return { raw: line } }
    })
  } catch {
    return []
  }
}

/**
 * 创建 Dashboard HTTP 请求处理器。
 * 返回 true 表示已处理该请求；返回 false 则交还给调用方（如 /health 或 404）。
 */
export function createDashboardHandler(deps) {
  const {
    getOverview,
    setPanic,
    setModelOverride,
    resetModelOverrides,
    getMasterUmo,
    getReminderStore,
    getMemoryStore,
    getGroupMemoryStore,
    getStickerLibrary,
    getAuditPath,
  } = deps

  return async function handleDashboardRequest(req, res, url) {
    const pathname = url.pathname
    const method = req.method || 'GET'

    if (pathname !== '/' && !pathname.startsWith('/api/')) return false

    if (!isLoopbackHostHeader(req.headers?.host)) {
      sendJson(res, 403, { ok: false, error: 'loopback-only' })
      return true
    }

    if (method === 'GET' && pathname === '/') {
      sendHtml(res, renderDashboardHtml())
      return true
    }

    if (method !== 'GET' && method !== 'HEAD') {
      const guard = checkWriteGuard(req)
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error })
        return true
      }
    }

    try {
      // 1. 概览
      if (method === 'GET' && pathname === '/api/overview') {
        sendJson(res, 200, { ok: true, ...(await getOverview()) })
        return true
      }

      // 2. 急停控制
      if (method === 'POST' && pathname === '/api/panic') {
        const body = await readJsonBody(req)
        await setPanic(Boolean(body?.panic))
        sendJson(res, 200, { ok: true, panic: Boolean(body?.panic) })
        return true
      }

      // 3. 模型热切
      if (method === 'POST' && pathname === '/api/models') {
        const body = await readJsonBody(req)
        const scope = String(body?.scope || 'private').toLowerCase()
        if (!['all', 'private', 'group', 'proactive', 'compact'].includes(scope)) {
          sendJson(res, 400, { ok: false, error: 'invalid-scope' })
          return true
        }
        const rawSpec = String(body?.spec || '').trim()
        if (!rawSpec || rawSpec.toLowerCase() === 'reset') {
          await resetModelOverrides(scope)
          sendJson(res, 200, { ok: true, scope, reset: true })
          return true
        }
        const spec = parseModelSpec(rawSpec)
        if (!spec) {
          sendJson(res, 400, { ok: false, error: 'invalid-model-spec' })
          return true
        }
        await setModelOverride(scope, spec)
        sendJson(res, 200, { ok: true, scope, spec })
        return true
      }

      // 4. 提醒管理
      if (method === 'GET' && pathname === '/api/reminders') {
        const store = getReminderStore?.()
        const includeDone = url.searchParams.get('includeDone') === '1'
        const items = store ? store.list({ includeDone }) : []
        sendJson(res, 200, { ok: true, enabled: Boolean(store), items })
        return true
      }
      if (method === 'POST' && pathname === '/api/reminders') {
        const store = getReminderStore?.()
        if (!store) { sendJson(res, 503, { ok: false, error: 'reminders-disabled' }); return true }
        const masterUmo = getMasterUmo?.()
        if (!masterUmo) { sendJson(res, 400, { ok: false, error: 'master-umo-unavailable' }); return true }
        const body = await readJsonBody(req)
        const resAdd = await store.add({
          umo: masterUmo,
          text: body?.text,
          dueAt: body?.dueAt,
          inMinutes: body?.inMinutes,
          repeat: body?.repeat || 'none',
          source: 'dashboard',
        })
        sendJson(res, resAdd.ok ? 200 : 400, resAdd)
        return true
      }
      const remDelMatch = method === 'DELETE' && pathname.match(/^\/api\/reminders\/([a-z0-9-]+)$/i)
      if (remDelMatch) {
        const store = getReminderStore?.()
        if (!store) { sendJson(res, 503, { ok: false, error: 'reminders-disabled' }); return true }
        const resDel = await store.cancel(remDelMatch[1])
        sendJson(res, resDel.ok ? 200 : 404, resDel)
        return true
      }

      // 5. 记忆库与恢复卡
      if (method === 'GET' && pathname === '/api/memory/umos') {
        const priv = getMemoryStore?.()
        const grp = getGroupMemoryStore?.()
        const list = []
        if (priv) {
          for (const row of priv.listUmos()) {
            const st = priv.stats(row.umo)
            list.push({ ...row, scope: 'private', active_facts: st?.facts?.active ?? 0 })
          }
        }
        if (grp) {
          for (const row of grp.listUmos()) {
            const st = grp.stats(row.umo)
            list.push({ ...row, scope: 'group', active_facts: st?.facts?.active ?? 0 })
          }
        }
        sendJson(res, 200, { ok: true, umos: list })
        return true
      }
      if (method === 'GET' && pathname === '/api/memory/facts') {
        const umo = String(url.searchParams.get('umo') || '').trim()
        const scope = url.searchParams.get('scope') === 'group' ? 'group' : 'private'
        const includeArchived = url.searchParams.get('includeArchived') !== '0'
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase()
        const store = scope === 'group' ? getGroupMemoryStore?.() : getMemoryStore?.()
        if (!store || !umo) { sendJson(res, 400, { ok: false, error: 'invalid-store-or-umo' }); return true }
        let facts = store.listFacts(umo, { includeArchived })
        if (q) facts = facts.filter((f) => String(f.text || '').toLowerCase().includes(q) || String(f.kind || '').toLowerCase().includes(q))
        const recovery = store.recoveryRead(umo)
        const stats = store.stats(umo)
        sendJson(res, 200, { ok: true, umo, scope, stats, recovery, facts })
        return true
      }
      const factActMatch = method === 'POST' && pathname.match(/^\/api\/memory\/facts\/(\d+)\/(pin|archive|restore)$/)
      if (factActMatch) {
        const id = Number(factActMatch[1])
        const action = factActMatch[2]
        const body = await readJsonBody(req)
        const umo = String(body?.umo || '').trim()
        const store = body?.scope === 'group' ? getGroupMemoryStore?.() : getMemoryStore?.()
        if (!store || !umo) { sendJson(res, 400, { ok: false, error: 'invalid-store-or-umo' }); return true }
        let result
        if (action === 'pin') result = store.pinFact(umo, { id, pinned: body?.pinned !== false })
        else if (action === 'archive') result = store.forgetFact(umo, { id })
        else result = store.restoreFact(umo, { id })
        sendJson(res, result.ok ? 200 : 404, result)
        return true
      }

      // 6. 日记时间轴
      if (method === 'GET' && pathname === '/api/journals') {
        const store = getMemoryStore?.()
        const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 20))
        const entries = store ? store.journalRead(limit) : []
        sendJson(res, 200, { ok: true, entries })
        return true
      }

      // 7. 表情包画廊
      if (method === 'GET' && pathname === '/api/stickers') {
        const lib = getStickerLibrary?.()
        const entries = lib ? await lib.listAll() : []
        sendJson(res, 200, { ok: true, tags: STICKER_TAGS, entries })
        return true
      }
      const stickerImgMatch = method === 'GET' && pathname.match(/^\/api\/stickers\/([a-f0-9]{64})\/image$/)
      if (stickerImgMatch) {
        const lib = getStickerLibrary?.()
        const resolved = lib ? await lib.resolve(stickerImgMatch[1]) : null
        if (!resolved) { sendJson(res, 404, { ok: false, error: 'sticker-not-found' }); return true }
        const bytes = await readFile(resolved.path)
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[resolved.ext] || 'application/octet-stream',
          'Content-Length': bytes.length,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(bytes)
        return true
      }
      const stickerMutMatch = pathname.match(/^\/api\/stickers\/([a-f0-9]{64})$/)
      if (stickerMutMatch && method === 'PATCH') {
        const lib = getStickerLibrary?.()
        if (!lib) { sendJson(res, 503, { ok: false, error: 'stickers-unavailable' }); return true }
        const body = await readJsonBody(req)
        const updated = await lib.update(stickerMutMatch[1], { tag: body?.tag, description: body?.description })
        sendJson(res, updated.ok ? 200 : 400, updated)
        return true
      }
      if (stickerMutMatch && method === 'DELETE') {
        const lib = getStickerLibrary?.()
        if (!lib) { sendJson(res, 503, { ok: false, error: 'stickers-unavailable' }); return true }
        const block = url.searchParams.get('block') === '1'
        const removed = await lib.remove(stickerMutMatch[1], { block })
        sendJson(res, removed.ok ? 200 : 404, removed)
        return true
      }

      // 8. 审计日志
      if (method === 'GET' && pathname === '/api/audit') {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 80))
        const path = getAuditPath?.()
        const events = path ? await readTailNdjson(path, limit) : []
        sendJson(res, 200, { ok: true, events })
        return true
      }

      sendJson(res, 404, { ok: false, error: 'api-not-found' })
      return true
    } catch (err) {
      const status = Number(err?.status) || 500
      sendJson(res, status, { ok: false, error: String(err?.message || err) })
      return true
    }
  }
}

export function renderDashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>dsh-qq-persona 本地控制台</title>
<style>
  :root {
    --bg: #0f1117; --panel: #171a23; --panel-2: #1f2430; --border: #2a3142;
    --text: #e6eaf2; --muted: #9aa4b8; --accent: #6ea8fe; --ok: #3dd68c;
    --warn: #f5b942; --danger: #f26b6b; --radius: 10px;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f5f7fb; --panel: #ffffff; --panel-2: #f0f3f9; --border: #dde3ee;
      --text: #1b2230; --muted: #5f6b82; --accent: #2563eb; --ok: #15803d;
      --warn: #b45309; --danger: #dc2626;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); font-size: 14px; line-height: 1.5; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; background: var(--panel); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 10; }
  header h1 { margin: 0; font-size: 16px; display: flex; align-items: center; gap: 10px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--panel-2); color: var(--muted); border: 1px solid var(--border); }
  .badge.ok { color: var(--ok); border-color: var(--ok); }
  .badge.danger { color: var(--danger); border-color: var(--danger); }
  .badge.warn { color: var(--warn); border-color: var(--warn); }
  nav { display: flex; gap: 6px; padding: 10px 20px; background: var(--panel); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
  nav button { background: transparent; color: var(--muted); border: 1px solid transparent; padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; }
  nav button.active { background: var(--panel-2); color: var(--text); border-color: var(--border); font-weight: 600; }
  main { max-width: 1120px; margin: 18px auto; padding: 0 20px 40px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; }
  .card h2 { margin: 0 0 10px; font-size: 14px; color: var(--muted); font-weight: 600; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .space { justify-content: space-between; }
  button.btn { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  button.btn:hover { border-color: var(--accent); }
  button.btn.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.btn.danger { background: var(--danger); color: #fff; border-color: var(--danger); }
  input, select { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 6px 10px; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  .muted { color: var(--muted); font-size: 12px; }
  .hidden { display: none !important; }
  .sticker-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 12px; }
  .sticker-card { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
  .sticker-card img { width: 100%; height: 140px; object-fit: contain; background: var(--bg); border-radius: 6px; }
  .journal-item { border-left: 3px solid var(--accent); padding: 8px 12px; margin-bottom: 12px; background: var(--panel-2); border-radius: 0 8px 8px 0; }
  pre.log { background: var(--panel-2); padding: 10px; border-radius: 8px; overflow: auto; max-height: 520px; font-size: 12px; margin: 0; }
  #toast { position: fixed; right: 20px; bottom: 20px; background: var(--panel-2); border: 1px solid var(--accent); padding: 10px 14px; border-radius: 8px; display: none; z-index: 99; }
</style>
</head>
<body>
<header>
  <h1>dsh-qq-persona <span id="hdr-ver" class="badge">v2</span> <span id="hdr-status" class="badge">加载中…</span></h1>
  <div class="row">
    <button class="btn" onclick="refreshAll()">刷新</button>
    <button id="btn-panic" class="btn danger" onclick="togglePanic()">急停</button>
  </div>
</header>
<nav>
  <button class="active" data-tab="overview" onclick="switchTab('overview', this)">概览与模型</button>
  <button data-tab="reminders" onclick="switchTab('reminders', this)">提醒管理</button>
  <button data-tab="memory" onclick="switchTab('memory', this)">记忆与恢复卡</button>
  <button data-tab="journals" onclick="switchTab('journals', this)">日记时间轴</button>
  <button data-tab="stickers" onclick="switchTab('stickers', this)">表情包画廊</button>
  <button data-tab="audit" onclick="switchTab('audit', this)">审计日志</button>
</nav>
<main>
  <section id="tab-overview">
    <div class="grid" id="overview-cards"></div>
    <div class="card" style="margin-top:14px">
      <h2>分场景模型热切换（下一轮生效）</h2>
      <div class="row">
        <select id="model-scope">
          <option value="private">主模型 (private)</option>
          <option value="group">群聊 (group)</option>
          <option value="proactive">主动/提醒 (proactive)</option>
          <option value="compact">整理 (compact)</option>
          <option value="all">全部 (all)</option>
        </select>
        <input id="model-spec" placeholder="provider/model 或 reset" style="min-width:260px" />
        <button class="btn primary" onclick="applyModel()">应用</button>
        <button class="btn" onclick="resetModel()">恢复默认</button>
      </div>
      <div id="model-list" class="muted" style="margin-top:10px"></div>
    </div>
  </section>

  <section id="tab-reminders" class="hidden">
    <div class="card" style="margin-bottom:14px">
      <h2>新建主人提醒</h2>
      <div class="row">
        <input id="rem-text" placeholder="提醒内容（例如：交实验报告）" style="flex:1;min-width:220px" />
        <input id="rem-time" placeholder="2026-12-19 09:00 或 09:00" style="width:185px" />
        <input id="rem-mins" type="number" min="1" placeholder="或 N 分钟后" style="width:115px" />
        <select id="rem-repeat">
          <option value="none">一次性</option>
          <option value="daily">每天</option>
          <option value="weekly">每周</option>
        </select>
        <button class="btn primary" onclick="createReminder()">添加</button>
      </div>
    </div>
    <div class="card">
      <div class="row space" style="margin-bottom:8px">
        <h2 style="margin:0">提醒列表</h2>
        <label class="muted"><input type="checkbox" id="rem-show-done" onchange="loadReminders()" /> 显示已完成/已取消</label>
      </div>
      <div id="rem-table"></div>
    </div>
  </section>

  <section id="tab-memory" class="hidden">
    <div class="card" style="margin-bottom:14px">
      <div class="row">
        <select id="mem-umo" onchange="loadFacts()" style="min-width:260px"></select>
        <input id="mem-query" placeholder="关键词过滤…" oninput="loadFacts()" />
        <label class="muted"><input type="checkbox" id="mem-archived" checked onchange="loadFacts()" /> 含已归档</label>
        <button class="btn" onclick="loadUmos()">重载联系人</button>
      </div>
      <div id="mem-recovery" class="muted" style="margin-top:10px"></div>
    </div>
    <div class="card">
      <h2>记忆条目</h2>
      <div id="mem-table"></div>
    </div>
  </section>

  <section id="tab-journals" class="hidden">
    <div class="card">
      <h2>最近私人日记（仅本地回环可见）</h2>
      <div id="journal-list"></div>
    </div>
  </section>

  <section id="tab-stickers" class="hidden">
    <div class="card">
      <div class="row space" style="margin-bottom:10px">
        <h2 style="margin:0">已收集表情包</h2>
        <span id="sticker-count" class="muted"></span>
      </div>
      <div id="sticker-grid" class="sticker-grid"></div>
    </div>
  </section>

  <section id="tab-audit" class="hidden">
    <div class="card">
      <div class="row space" style="margin-bottom:8px">
        <h2 style="margin:0">最近审计事件</h2>
        <button class="btn" onclick="loadAudit()">刷新日志</button>
      </div>
      <pre id="audit-log" class="log"></pre>
    </div>
  </section>
</main>
<div id="toast"></div>
<script>
const H = { 'Content-Type': 'application/json', 'X-DSH-Dashboard': '1' };
let overviewData = null;
let stickerTags = [];

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(window._t);
  window._t = setTimeout(() => { el.style.display = 'none'; }, 2600);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function fmtTs(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({ ok: false, error: 'bad-json' }));
  if (!res.ok || data.ok === false) throw new Error(data.error || data.reason || ('HTTP ' + res.status));
  return data;
}

function switchTab(name, btn) {
  document.querySelectorAll('main > section').forEach((s) => s.classList.add('hidden'));
  document.getElementById('tab-' + name).classList.remove('hidden');
  document.querySelectorAll('nav button').forEach((b) => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  if (name === 'reminders') loadReminders();
  if (name === 'memory') loadUmos();
  if (name === 'journals') loadJournals();
  if (name === 'stickers') loadStickers();
  if (name === 'audit') loadAudit();
}

async function loadOverview() {
  const d = await api('/api/overview');
  overviewData = d;
  document.getElementById('hdr-ver').textContent = 'v' + (d.version || '2');
  const st = document.getElementById('hdr-status');
  st.className = 'badge ' + (d.panic ? 'danger' : (d.onebot?.connected ? 'ok' : 'warn'));
  st.textContent = d.panic ? '已急停 (PANIC)' : (d.onebot?.connected ? 'OneBot 已连接' : 'OneBot 未连接');
  const pBtn = document.getElementById('btn-panic');
  pBtn.textContent = d.panic ? '解除急停' : '一键急停';
  pBtn.className = 'btn ' + (d.panic ? 'primary' : 'danger');

  const cards = [
    ['连接状态', 'WS: ' + (d.onebot?.connected ? '在线' : '断开') + '<br/>QQ: ' + (d.onebot?.selfId || '-') + '<br/>心跳: ' + fmtTs(d.onebot?.lastHeartbeatAt)],
    ['记忆与压缩', '私聊库: ' + (d.memoryReady ? 'OK' : '未就绪') + '<br/>群聊库: ' + (d.groupMemoryReady ? 'OK' : '关闭') + '<br/>压缩: ' + (d.contextMaintenance?.status || 'idle')],
    ['提醒与主动聊', '待触发提醒: ' + (d.reminders?.pendingCount ?? 0) + '<br/>主动开聊: ' + (d.proactive?.enabled ? d.proactive.status : '关闭') + '<br/>戳一戳: ' + (d.poke?.enabled ? '开启' : '关闭')],
    ['当前人格状态', '心情: ' + esc(d.selfState?.mood || '-') + '<br/>精力: ' + esc(d.selfState?.energy ?? '-') + '<br/>表达: ' + esc(d.selfState?.expression || '-')],
  ];
  document.getElementById('overview-cards').innerHTML = cards.map(([t, b]) => '<div class="card"><h2>' + t + '</h2><div>' + b + '</div></div>').join('');
  const m = d.models || {};
  const f = (x) => x ? (x.provider + '/' + x.model) : '(继承主模型)';
  document.getElementById('model-list').textContent = '当前生效：private=' + f(m.private) + ' ｜ group=' + f(m.group) + ' ｜ proactive=' + f(m.proactive) + ' ｜ compact=' + f(m.compact);
}

async function togglePanic() {
  try {
    await api('/api/panic', { method: 'POST', headers: H, body: JSON.stringify({ panic: !overviewData?.panic }) });
    toast(!overviewData?.panic ? '已进入全局急停' : '已解除急停');
    await loadOverview();
  } catch (e) { toast('操作失败: ' + e.message); }
}

async function applyModel() {
  const scope = document.getElementById('model-scope').value;
  const spec = document.getElementById('model-spec').value.trim();
  if (!spec) return toast('请输入 provider/model');
  try {
    await api('/api/models', { method: 'POST', headers: H, body: JSON.stringify({ scope, spec }) });
    toast('模型已更新（下一轮生效）');
    await loadOverview();
  } catch (e) { toast('切换失败: ' + e.message); }
}

async function resetModel() {
  const scope = document.getElementById('model-scope').value;
  try {
    await api('/api/models', { method: 'POST', headers: H, body: JSON.stringify({ scope, spec: 'reset' }) });
    toast('已恢复默认模型');
    await loadOverview();
  } catch (e) { toast('恢复失败: ' + e.message); }
}

async function loadReminders() {
  const inc = document.getElementById('rem-show-done').checked ? '1' : '0';
  const d = await api('/api/reminders?includeDone=' + inc);
  const el = document.getElementById('rem-table');
  if (!d.items.length) { el.innerHTML = '<div class="muted">暂无提醒</div>'; return; }
  el.innerHTML = '<table><tr><th>ID</th><th>触发时间</th><th>周期</th><th>状态</th><th>内容</th><th>操作</th></tr>' +
    d.items.map((r) => '<tr><td><code>' + esc(r.id) + '</code></td><td>' + fmtTs(r.dueAt) + '</td><td>' + esc(r.repeat) + '</td><td>' + esc(r.status) + '</td><td>' + esc(r.text) + '</td><td>' +
      (r.status === 'pending' ? '<button class="btn danger" onclick="cancelReminder(\\'' + esc(r.id) + '\\')">取消</button>' : '-') + '</td></tr>').join('') + '</table>';
}

async function createReminder() {
  const text = document.getElementById('rem-text').value.trim();
  const dueAt = document.getElementById('rem-time').value.trim();
  const inMinutes = document.getElementById('rem-mins').value.trim();
  const repeat = document.getElementById('rem-repeat').value;
  if (!text) return toast('请输入提醒内容');
  try {
    await api('/api/reminders', { method: 'POST', headers: H, body: JSON.stringify({ text, dueAt: dueAt || undefined, inMinutes: inMinutes ? Number(inMinutes) : undefined, repeat }) });
    document.getElementById('rem-text').value = '';
    toast('已创建提醒');
    await loadReminders();
    await loadOverview();
  } catch (e) { toast('创建失败: ' + e.message); }
}

async function cancelReminder(id) {
  try {
    await api('/api/reminders/' + encodeURIComponent(id), { method: 'DELETE', headers: H });
    toast('已取消 ' + id);
    await loadReminders();
    await loadOverview();
  } catch (e) { toast('取消失败: ' + e.message); }
}

async function loadUmos() {
  const d = await api('/api/memory/umos');
  const sel = document.getElementById('mem-umo');
  const prev = sel.value;
  sel.innerHTML = d.umos.map((u) => '<option value="' + esc(u.scope + '|' + u.umo) + '">[' + esc(u.scope) + '] ' + esc(u.umo) + ' (活跃:' + u.active_facts + ')</option>').join('');
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  if (sel.value) await loadFacts();
  else document.getElementById('mem-table').innerHTML = '<div class="muted">暂无记忆数据</div>';
}

async function loadFacts() {
  const raw = document.getElementById('mem-umo').value;
  if (!raw) return;
  const idx = raw.indexOf('|');
  const scope = raw.slice(0, idx), umo = raw.slice(idx + 1);
  const inc = document.getElementById('mem-archived').checked ? '1' : '0';
  const q = document.getElementById('mem-query').value.trim();
  const d = await api('/api/memory/facts?scope=' + encodeURIComponent(scope) + '&umo=' + encodeURIComponent(umo) + '&includeArchived=' + inc + '&q=' + encodeURIComponent(q));
  const rec = d.recovery ? ('恢复卡(rev ' + d.recovery.revision + ')：关系=' + esc(d.recovery.relationship) + ' ｜ 话题=' + esc(d.recovery.topic)) : '暂无恢复卡';
  document.getElementById('mem-recovery').innerHTML = rec;
  if (!d.facts.length) { document.getElementById('mem-table').innerHTML = '<div class="muted">无匹配记忆条目</div>'; return; }
  document.getElementById('mem-table').innerHTML = '<table><tr><th>ID</th><th>类型</th><th>重要度</th><th>状态</th><th>内容</th><th>操作</th></tr>' +
    d.facts.map((f) => '<tr><td>' + f.id + '</td><td>' + esc(f.kind) + '</td><td>' + f.importance + '</td><td>' + (f.archived ? '已归档' : (f.pinned ? '置顶' : '活跃')) + '</td><td>' + esc(f.text) + '</td><td class="row">' +
      (f.archived
        ? '<button class="btn" onclick="factAction(' + f.id + ',\\'restore\\')">恢复</button>'
        : '<button class="btn" onclick="factAction(' + f.id + ',\\'pin\\',' + (!f.pinned) + ')">' + (f.pinned ? '取消置顶' : '置顶') + '</button><button class="btn danger" onclick="factAction(' + f.id + ',\\'archive\\')">归档</button>') +
      '</td></tr>').join('') + '</table>';
}

async function factAction(id, action, pinned) {
  const raw = document.getElementById('mem-umo').value;
  const idx = raw.indexOf('|');
  const scope = raw.slice(0, idx), umo = raw.slice(idx + 1);
  try {
    await api('/api/memory/facts/' + id + '/' + action, { method: 'POST', headers: H, body: JSON.stringify({ scope, umo, pinned }) });
    toast('已更新记忆 #' + id);
    await loadFacts();
  } catch (e) { toast('失败: ' + e.message); }
}

async function loadJournals() {
  const d = await api('/api/journals?limit=30');
  const el = document.getElementById('journal-list');
  if (!d.entries.length) { el.innerHTML = '<div class="muted">暂无日记</div>'; return; }
  el.innerHTML = d.entries.map((j) => '<div class="journal-item"><div class="muted">' + esc(j.day) + ' ｜ 心情: ' + esc(j.mood || '-') + ' ｜ 精力: ' + esc(j.energy ?? '-') + ' ｜ 表达: ' + esc(j.expression || '-') + '</div><div style="margin-top:6px;white-space:pre-wrap">' + esc(j.text) + '</div></div>').join('');
}

async function loadStickers() {
  const d = await api('/api/stickers');
  stickerTags = d.tags || [];
  document.getElementById('sticker-count').textContent = '共 ' + d.entries.length + ' 张';
  const el = document.getElementById('sticker-grid');
  if (!d.entries.length) { el.innerHTML = '<div class="muted">暂无收藏表情包</div>'; return; }
  el.innerHTML = d.entries.map((s) => '<div class="sticker-card">' +
    '<img loading="lazy" src="/api/stickers/' + s.id + '/image" alt="' + esc(s.description) + '" />' +
    '<select id="st-tag-' + s.id + '">' + stickerTags.map((t) => '<option value="' + t + '"' + (t === s.tag ? ' selected' : '') + '>' + t + '</option>').join('') + '</select>' +
    '<input id="st-desc-' + s.id + '" value="' + esc(s.description) + '" />' +
    '<div class="row space"><button class="btn" onclick="saveSticker(\\'' + s.id + '\\')">保存</button><button class="btn danger" onclick="delSticker(\\'' + s.id + '\\', false)">删除</button></div>' +
    '</div>').join('');
}

async function saveSticker(id) {
  const tag = document.getElementById('st-tag-' + id).value;
  const description = document.getElementById('st-desc-' + id).value.trim();
  try {
    await api('/api/stickers/' + id, { method: 'PATCH', headers: H, body: JSON.stringify({ tag, description }) });
    toast('已保存表情包信息');
  } catch (e) { toast('保存失败: ' + e.message); }
}

async function delSticker(id, block) {
  try {
    await api('/api/stickers/' + id + '?block=' + (block ? '1' : '0'), { method: 'DELETE', headers: H });
    toast('已删除表情包');
    await loadStickers();
  } catch (e) { toast('删除失败: ' + e.message); }
}

async function loadAudit() {
  const d = await api('/api/audit?limit=80');
  document.getElementById('audit-log').textContent = d.events.map((e) => JSON.stringify(e)).join('\\n') || '暂无审计日志';
}

function refreshAll() { loadOverview().catch((e) => toast(e.message)); }
loadOverview().catch((e) => toast(e.message));
</script>
</body>
</html>`
}
