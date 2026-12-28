import { guardOutbound } from './persona.js'

// Prefer model-authored semantic bubbles. Legacy text is split only at sentence
// boundaries, never at every comma or a fixed character offset.
export function replyMessages(value, { maxMessages = 3, maxChars = 300, softChars = 70 } = {}) {
  const parts = Array.isArray(value?.messages) ? value.messages : [value?.text ?? value ?? '']
  if (!parts.length || parts.some(part => typeof part !== 'string')) return { ok: false, reason: 'invalid-reply' }
  const raw = parts.map(part => part.trim()).filter(Boolean).join('\n')
  if (raw.length > maxChars) return { ok: false, reason: 'too-long' }
  const verdict = guardOutbound(raw, Math.max(maxChars, raw.length))
  if (!verdict.ok) return { ok: false, reason: verdict.category }
  const messages = []
  for (const part of parts) {
    const paragraphs = part.trim().split(/\n+/).filter(Boolean)
    for (const paragraph of paragraphs) {
      const sentences = paragraph.match(/[^。！？!?]+[。！？!?]+[”’」』）)]*|[^。！？!?]+$/gu) || [paragraph]
      let current = ''
      for (const sentence of sentences) {
        if (current && current.length + sentence.length > softChars) { messages.push(current.trim()); current = '' }
        current += sentence
      }
      if (current.trim()) messages.push(current.trim())
    }
  }
  while (messages.length > maxMessages) {
    messages[maxMessages - 1] += messages.splice(maxMessages, 1)[0]
  }
  return { ok: true, messages: messages.filter(Boolean) }
}

export function bubbleDelay(text, { minMs = 600, maxMs = 1400 } = {}) {
  return Math.min(maxMs, Math.max(minMs, 350 + Array.from(String(text)).length * 22))
}
