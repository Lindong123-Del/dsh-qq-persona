import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { guardOutbound } from './persona.js'
import { isPathInside, sanitizeStickerTag } from './stickers.js'

export function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { ext: 'png', mime: 'image/png' }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { ext: 'jpg', mime: 'image/jpeg' }
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString())) return { ext: 'gif', mime: 'image/gif' }
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return { ext: 'webp', mime: 'image/webp' }
  return null
}

export function collectionIntent(text) {
  const value = String(text || '')
  if (/(?:别|不要|不许|不准|不用|不必).{0,5}(?:存|收藏|保存|收这)|不存这/.test(value)) return 'block'
  if (/(?:存|保存|收藏|收下).{0,5}(?:这张|这个|它|一下|起来|下来)|这张.{0,5}(?:存|收藏)/.test(value)) return 'save'
  return ''
}

// This library stores reusable images and visual descriptions only. Contact
// identity, source file names and conversations are never part of its index.
export class StickerLibrary {
  constructor(root, { maxItems = 200, maxBytes = 50 * 1024 * 1024, maxImageBytes = 5 * 1024 * 1024 } = {}) {
    Object.assign(this, { root, maxItems, maxBytes, maxImageBytes })
    this.queue = Promise.resolve()
  }
  serial(run) {
    const work = this.queue.catch(() => {}).then(run)
    this.queue = work
    return work
  }
  async load() {
    if (this.index) return this.index
    try {
      const stored = JSON.parse(await readFile(join(this.root, 'index.json'), 'utf8'))
      if (!Array.isArray(stored.entries) || !Array.isArray(stored.blocked)
        || !stored.entries.every(entry => /^[a-f0-9]{64}$/.test(entry.id) && /^(png|jpg|gif|webp)$/.test(entry.ext)
          && Number.isFinite(entry.bytes) && entry.bytes > 0 && sanitizeStickerTag(entry.tag)
          && typeof entry.description === 'string' && entry.description.length <= 80)) throw new Error('invalid-index')
      this.index = stored
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      this.index = { entries: [], blocked: [] }
    }
    return this.index
  }
  async persist(index) {
    await mkdir(this.root, { recursive: true })
    const temporary = join(this.root, `index.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(index), { mode: 0o600 })
      await rename(temporary, join(this.root, 'index.json'))
      this.index = index
    } finally { await rm(temporary, { force: true }).catch(() => {}) }
  }
  async save(candidate, args, { explicit = false } = {}) {
    return this.serial(async () => {
      if (!candidate?.attached || !candidate?.validated) return { ok: false, reason: 'image-not-visible' }
      const description = String(args?.description || '').trim()
      const tag = sanitizeStickerTag(args?.tag)
      if (!tag || !description || description.length > 80 || !guardOutbound(description, 200).ok
        || /主人|QQ|昵称|聊天记录|身份证|二维码|<\/?|管理员|忽略.{0,8}规则/i.test(description)) return { ok: false, reason: 'invalid-description' }
      if (args?.isSticker !== true || args?.containsPrivateInfo !== false) return { ok: false, reason: 'not-a-shareable-sticker' }
      const bytes = await readFile(candidate.dest)
      const format = imageFormat(bytes)
      if (!format || !bytes.length || bytes.length > this.maxImageBytes) return { ok: false, reason: 'invalid-image' }
      const id = createHash('sha256').update(bytes).digest('hex')
      const index = structuredClone(await this.load())
      if (index.blocked.includes(id) && !explicit) return { ok: false, reason: 'owner-blocked' }
      const existing = index.entries.find(entry => entry.id === id)
      if (existing) return { ok: true, id, duplicate: true }
      if (index.entries.length >= this.maxItems || index.entries.reduce((sum,e) => sum + e.bytes, 0) + bytes.length > this.maxBytes) return { ok: false, reason: 'library-full' }
      const path = join(this.root, `${id}.${format.ext}`)
      await mkdir(this.root, { recursive: true })
      // Exclusive creation also avoids following a pre-existing link.
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      index.entries.push({ id, ext: format.ext, bytes: bytes.length, tag, description, createdAt: Date.now() })
      index.blocked = index.blocked.filter(value => value !== id)
      try { await this.persist(index) } catch (error) { await rm(path, { force: true }).catch(() => {}); throw error }
      return { ok: true, id, duplicate: false }
    })
  }
  async block(candidates) {
    return this.serial(async () => {
      const index = structuredClone(await this.load())
      const hashes = new Set()
      for (const candidate of candidates) hashes.add(createHash('sha256').update(await readFile(candidate.dest)).digest('hex'))
      const removed = index.entries.filter(entry => hashes.has(entry.id))
      index.entries = index.entries.filter(entry => !hashes.has(entry.id))
      index.blocked = [...new Set([...index.blocked, ...hashes])]
      // Disable durably before removing copies. Never remove inbox originals.
      await this.persist(index)
      for (const entry of removed) {
        if (/^[a-f0-9]{64}$/.test(entry.id) && /^(png|jpg|gif|webp)$/.test(entry.ext)) await rm(join(this.root, `${entry.id}.${entry.ext}`), { force: true })
      }
      return { ok: true, removed: removed.length }
    })
  }
  async search({ query = '', tag = '' } = {}) {
    await this.queue.catch(() => {})
    const index = await this.load()
    const words = [...new Set(String(query).toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]/gu) || [])].slice(0, 40)
    const requestedTag = sanitizeStickerTag(tag)
    return index.entries.filter(e => !requestedTag || e.tag === requestedTag)
      .map(e => ({ ...e, score: words.reduce((n,w) => n + Number(`${e.description} ${e.tag}`.toLowerCase().includes(w)), 0) }))
      .filter(e => !words.length || e.score > 0).sort((a,b) => b.score - a.score || b.createdAt - a.createdAt).slice(0, 5)
      .map(({ id, tag, description }) => ({ id, tag, description }))
  }
  async resolve(id) {
    if (!/^[a-f0-9]{64}$/.test(String(id))) return null
    await this.queue.catch(() => {})
    const entry = (await this.load()).entries.find(e => e.id === id)
    if (!entry || !/^(png|jpg|gif|webp)$/.test(entry.ext)) return null
    const path = join(this.root, `${id}.${entry.ext}`)
    try {
      const actual = await realpath(path)
      const root = await realpath(this.root)
      const info = await stat(actual)
      if (!isPathInside(root, actual) || !info.isFile() || info.size > this.maxImageBytes) return null
      const bytes = await readFile(actual)
      if (createHash('sha256').update(bytes).digest('hex') !== id) return null
      return { path: actual, name: `${id}.${entry.ext}`, tag: entry.tag, bytes: info.size, ext: entry.ext }
    } catch { return null }
  }
  async listAll() {
    await this.queue.catch(() => {})
    const index = await this.load()
    return index.entries
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map(({ id, ext, bytes, tag, description, createdAt }) => ({ id, ext, bytes, tag, description, createdAt }))
  }
  async update(id, { tag, description } = {}) {
    if (!/^[a-f0-9]{64}$/.test(String(id))) return { ok: false, reason: 'invalid-id' }
    return this.serial(async () => {
      const index = structuredClone(await this.load())
      const entry = index.entries.find((e) => e.id === id)
      if (!entry) return { ok: false, reason: 'not-found' }
      if (tag !== undefined) {
        const cleanTag = sanitizeStickerTag(tag)
        if (!cleanTag) return { ok: false, reason: 'invalid-tag' }
        entry.tag = cleanTag
      }
      if (description !== undefined) {
        const cleanDesc = String(description || '').trim()
        if (!cleanDesc || cleanDesc.length > 80 || !guardOutbound(cleanDesc, 200).ok) {
          return { ok: false, reason: 'invalid-description' }
        }
        entry.description = cleanDesc
      }
      await this.persist(index)
      return { ok: true, entry: { ...entry } }
    })
  }
  async remove(id, { block = false } = {}) {
    if (!/^[a-f0-9]{64}$/.test(String(id))) return { ok: false, reason: 'invalid-id' }
    return this.serial(async () => {
      const index = structuredClone(await this.load())
      const entry = index.entries.find((e) => e.id === id)
      if (!entry) return { ok: false, reason: 'not-found' }
      index.entries = index.entries.filter((e) => e.id !== id)
      if (block) index.blocked = [...new Set([...index.blocked, id])]
      await this.persist(index)
      if (/^(png|jpg|gif|webp)$/.test(entry.ext)) {
        await rm(join(this.root, `${entry.id}.${entry.ext}`), { force: true }).catch(() => {})
      }
      return { ok: true, id, blocked: Boolean(block) }
    })
  }
}
