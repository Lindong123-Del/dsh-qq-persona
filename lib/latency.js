import { bubbleDelay } from './conversation.js'

// The caller validates the complete tool arguments before enqueueing. One chain
// owns all writes, including the final fallback, so draining never replays text.
export class ReplyDelivery {
  constructor({ write, isOpen, pause, minMs, maxMs, onFirst = () => {}, onError = () => {} }) {
    Object.assign(this, { write, isOpen, pause, minMs, maxMs, onFirst, onError })
    this.sent = []
    this.closed = false
    this.chain = Promise.resolve()
  }

  enqueue(messages) {
    const batch = messages.slice()
    this.chain = this.chain.then(async () => {
      for (const message of batch) {
        if (this.closed || !this.isOpen()) break
        if (this.sent.length) await this.pause(bubbleDelay(message, { minMs: this.minMs, maxMs: this.maxMs }))
        if (this.closed || !this.isOpen()) break
        this.write(message)
        this.sent.push(message)
        if (this.sent.length === 1) this.onFirst()
      }
    }).catch(() => {
      // A write with an uncertain outcome is never retried automatically.
      this.closed = true
      this.onError()
    })
    return this.chain
  }

  drain() { return this.chain }
  close() { this.closed = true }
}

export function contextMaintenanceDue(mapping, usage, { maxTokens, maxTurns, idle = false }) {
  if (!mapping || (mapping.maintenanceRetryTurn || 0) > (mapping.totalTurns || 0)) return false
  const ratio = idle ? 0.8 : 1
  return Number.isFinite(usage?.used)
    ? usage.used >= Math.floor(maxTokens * ratio)
    : (mapping.turnsSinceCompact || 0) >= Math.ceil(maxTurns * ratio)
}
