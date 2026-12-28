// 入站图片下载、格式与尺寸解析、可选动图抽帧预览及临时文件清理。

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { imageFormat } from './sticker-library.js'

const execFileAsync = promisify(execFile)
const MAX_PIXELS = 16_000_000

/**
 * 纯 Node 解析 PNG / JPEG / GIF / WebP 尺寸，不依赖外部原生扩展。
 */
export function readImageDimensions(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  const fmt = imageFormat(bytes)
  if (!fmt) return null
  if (fmt.ext === 'png' && bytes.length >= 24) {
    return { ...fmt, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), animated: false }
  }
  if (fmt.ext === 'gif' && bytes.length >= 10) {
    return { ...fmt, width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8), animated: isAnimatedGif(bytes) }
  }
  if (fmt.ext === 'jpg') {
    let offset = 2
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue }
      const marker = bytes[offset + 1]
      if (marker === 0xd9 || marker === 0xda) break
      const len = bytes.readUInt16BE(offset + 2)
      if (len < 2) break
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (offset + 9 <= bytes.length) {
          return { ...fmt, width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5), animated: false }
        }
      }
      offset += 2 + len
    }
    return null
  }
  if (fmt.ext === 'webp' && bytes.length >= 30) {
    const chunk = bytes.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const flags = bytes[20]
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      return { ...fmt, width, height, animated: Boolean(flags & 0x02) }
    }
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = bytes.readUInt16LE(26) & 0x3fff
      const height = bytes.readUInt16LE(28) & 0x3fff
      return { ...fmt, width, height, animated: false }
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      return { ...fmt, width, height, animated: false }
    }
  }
  return null
}

function isAnimatedGif(bytes) {
  let frames = 0
  for (let i = 13; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9) {
      frames += 1
      if (frames >= 2) return true
    }
  }
  return false
}

async function downloadUrlBytes(url, { maxBytes, timeoutMs = 15_000 } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const reader = response.body?.getReader?.()
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (maxBytes && buf.length > maxBytes) throw new Error('image too large')
    return buf
  }
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (maxBytes && total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error('image too large')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

async function fetchImageBytes(item, { maxBytes, onebotHttp } = {}) {
  if (typeof item?.data === 'string' && item.data.trim()) {
    const raw = item.data.includes(',') ? item.data.slice(item.data.indexOf(',') + 1) : item.data
    const buf = Buffer.from(raw, 'base64')
    if (maxBytes && buf.length > maxBytes) throw new Error('image too large')
    return buf
  }
  if (item?.url && /^https?:\/\//i.test(item.url)) {
    return downloadUrlBytes(item.url, { maxBytes })
  }
  if (item?.file && onebotHttp) {
    const info = await onebotHttp.call('get_image', { file: item.file }, { timeoutMs: 8000 })
    const url = String(info?.data?.url || '').trim()
    if (/^https?:\/\//i.test(url)) return downloadUrlBytes(url, { maxBytes })
    const local = String(info?.data?.file || '').trim()
    if (local) {
      const st = await stat(local)
      if (maxBytes && st.size > maxBytes) throw new Error('image too large')
      return readFile(local)
    }
  }
  throw new Error('image source unavailable')
}

async function maybeBuildPreview(destPath, dims, { mediaDir, enablePythonPreview = true } = {}) {
  if (!enablePythonPreview || !dims) return null
  if (!dims.animated && Math.max(dims.width, dims.height) <= 1280) return null
  const scriptPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'image-preview.py')
  const previewPath = join(mediaDir, `preview-${Date.now()}-${randomUUID().slice(0, 8)}.png`)
  try {
    const { stdout } = await execFileAsync('python', [scriptPath, destPath, previewPath], { timeout: 5000, windowsHide: true })
    const meta = JSON.parse(String(stdout || '').trim() || '{}')
    const previewBytes = await readFile(previewPath)
    await rm(previewPath, { force: true }).catch(() => {})
    return {
      bytes: previewBytes,
      mediaType: 'image/png',
      frames: Math.min(3, Math.max(1, Number(meta.frames_sampled) || 1)),
    }
  } catch {
    await rm(previewPath, { force: true }).catch(() => {})
    return null
  }
}

/**
 * 下载、校验并注册入站图片附件，组装发给 agent.followup 的多模态 content 数组。
 */
export async function prepareInboundContent(envelope, images = [], {
  mediaDir,
  maxCount = 4,
  maxBytes = 5 * 1024 * 1024,
  attachmentStore = null,
  onebotHttp = null,
  enablePythonPreview = true,
  logger = null,
} = {}) {
  const content = []
  const saved = []
  const list = Array.isArray(images) ? images.slice(0, maxCount) : []
  if (list.length) await mkdir(mediaDir, { recursive: true })

  for (const item of list) {
    const origName = basename(String(item?.name || 'image.png')).replace(/[<>:"|?*\\\/]/g, '_') || 'image.png'
    let bytes
    try {
      bytes = await fetchImageBytes(item, { maxBytes, onebotHttp })
    } catch (err) {
      logger?.warn?.('inbound image fetch failed (%s): %s', origName, err?.message ?? err)
      continue
    }
    const dims = readImageDimensions(bytes)
    if (!dims || dims.width <= 0 || dims.height <= 0 || dims.width * dims.height > MAX_PIXELS) {
      logger?.warn?.('inbound image rejected (invalid format or dimensions): %s', origName)
      continue
    }
    const dest = join(mediaDir, `${Date.now()}-${randomUUID().slice(0, 8)}-${origName}`)
    await writeFile(dest, bytes)
    const entry = {
      kind: 'image',
      dest,
      name: origName,
      id: `img-${randomUUID().slice(0, 12)}`,
      attached: false,
      validated: false,
      vision: { width: dims.width, height: dims.height, animated: dims.animated, frames: 1 },
    }
    if (attachmentStore?.saveImage) {
      try {
        const preview = await maybeBuildPreview(dest, dims, { mediaDir, enablePythonPreview })
        const ref = preview
          ? await attachmentStore.saveImage({ data: new Uint8Array(preview.bytes), mediaType: preview.mediaType, name: `preview-${origName}.png` })
          : await attachmentStore.saveImage({ data: new Uint8Array(bytes), mediaType: dims.mime, name: origName })
        if (preview) entry.vision.frames = preview.frames
        const part = { type: 'image', attachment: ref }
        content.push(part)
        entry.part = part
        entry.attached = true
        entry.validated = true
      } catch (err) {
        logger?.warn?.('attachment saveImage failed (%s): %s', origName, err?.message ?? err)
      }
    }
    saved.push(entry)
  }

  let text = String(envelope || '')
  if (saved.length) {
    const lines = saved.map((f) => (
      f.attached
        ? `- 图片 image_id: ${f.id}（画面已提供，${f.vision.width}×${f.vision.height}${f.vision.animated ? `，动图抽样 ${f.vision.frames} 帧` : ''}）`
        : `- 图片 ${f.id}（画面暂不可用）`
    ))
    text = [text, '', '对方附带的图片：', ...lines].filter((x, i, a) => x !== '' || i === 0 || a[i - 1] !== '').join('\n')
  }
  content.unshift({ type: 'text', text: text || '(图片)' })
  return { content, images: saved }
}

export async function cleanupInboundMedia(mediaDir, { maxAgeMs = 24 * 60 * 60_000, logger = null } = {}) {
  try {
    const entries = await readdir(mediaDir, { withFileTypes: true })
    const cutoff = Date.now() - maxAgeMs
    let removed = 0
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const full = join(mediaDir, entry.name)
      const info = await stat(full).catch(() => null)
      if (info && info.mtimeMs < cutoff) {
        await rm(full, { force: true }).catch(() => {})
        removed += 1
      }
    }
    if (removed) logger?.info?.('inbound media cleanup: removed %d old files', removed)
    return removed
  } catch {
    return 0
  }
}
