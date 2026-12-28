// 上下文自动压缩（空闲优先 + 回复前兜底）与每日定时维护调度。

import { randomUUID } from 'node:crypto'

import { serializeContact } from './continuity.js'
import { isGroupKey } from './group.js'
import { contextMaintenanceDue } from './latency.js'

function createUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

export class ContextMaintenanceManager {
  constructor(deps) {
    this.deps = deps
    this.memoryTimer = null
  }

  cancelIdle(umo, force = false) {
    const { state } = this.deps
    clearTimeout(state.contextTimers.get(umo))
    state.contextTimers.delete(umo)
    const job = state.contextJobs.get(umo)
    if (!job || (!job.idle && !force) || job.controller.signal.aborted) return false
    job.controller.abort()
    if (job.phase === 'recovery') {
      try { Promise.resolve(job.agent.cancel?.({ kind: 'user' })).catch(() => {}) } catch { /* best effort */ }
    }
    return true
  }

  scheduleIdle(umo) {
    const { state, config, isStopping, canMaintainPersona, readContextUsage, getAgent, ensurePersonaAgent, audit, safeKey } = this.deps
    clearTimeout(state.contextTimers.get(umo))
    state.contextTimers.delete(umo)
    if (isStopping() || !config.contextAutoCompact || !canMaintainPersona(umo) || state.inboundPending.has(umo)) return
    const timer = setTimeout(() => {
      state.contextTimers.delete(umo)
      if (isStopping() || state.inboundPending.has(umo)) return
      if (state.contactQueues.has(umo)) { this.scheduleIdle(umo); return }
      const task = serializeContact(state.contactQueues, umo, async () => {
        if (isStopping() || state.inboundPending.has(umo) || !canMaintainPersona(umo)) return
        const sessionId = state.sessions[umo]?.sessionId
        if (!sessionId) return
        if (!contextMaintenanceDue(state.sessions[umo], readContextUsage(sessionId), {
          maxTokens: config.contextMaxTokens,
          maxTurns: config.contextMaxTurns,
          idle: true,
        })) return
        const live = getAgent(sessionId)
        if (live?.status === 'running') { this.scheduleIdle(umo); return }
        const agent = await ensurePersonaAgent(umo, sessionId)
        if (isStopping() || state.inboundPending.has(umo) || !agent) return
        if (agent.status === 'running') { this.scheduleIdle(umo); return }
        await this.maybeCompact(umo, sessionId, agent, { idle: true })
      }).catch(() => { audit('context-idle-failed', { umo: safeKey(umo) }) })
      state.contextTasks.add(task)
      task.finally(() => state.contextTasks.delete(task))
    }, config.contextIdleMs)
    timer.unref?.()
    state.contextTimers.set(umo, timer)
  }

  async maybeCompact(umo, sessionId, agent, { idle = false, force = false } = {}) {
    const {
      state,
      config,
      isStopping,
      readContextUsage,
      getCommandsService,
      readRecoveryTemplate,
      persistSessions,
      pendingReply,
      audit,
      safeKey,
    } = this.deps
    if (!force && !config.contextAutoCompact) return { ok: false, reason: 'disabled' }
    const mapping = state.sessions[umo]
    if (!mapping) return { ok: false, reason: 'no-session' }
    const usage = readContextUsage(sessionId)
    if (!force && !contextMaintenanceDue(mapping, usage, {
      maxTokens: config.contextMaxTokens,
      maxTurns: config.contextMaxTurns,
      idle,
    })) return { ok: false, reason: 'not-due' }
    if (isStopping() || (idle && state.inboundPending.has(umo))) return { ok: false, reason: 'cancelled' }

    const runtime = getCommandsService()
    const failed = (reason) => {
      mapping.maintenanceRetryTurn = (mapping.totalTurns || 0) + config.contextRetryTurns
      state.contextHealth = { ...state.contextHealth, status: reason }
      audit('context-compact', { umo: safeKey(umo), ok: false, reason })
      return { ok: false, reason }
    }
    if (!runtime?.execute) return failed('native-service-unavailable')
    if (!(isGroupKey(umo) ? state.groupMemory : state.memory)) return failed('memory-db-unavailable')

    state.checkpointing.add(umo)
    state.checkpointSaved.delete(umo)
    const controller = new AbortController()
    const job = { controller, agent, idle, phase: 'recovery', timedOut: false }
    state.contextJobs.set(umo, job)
    const cancelled = () => {
      if (!controller.signal.aborted || job.timedOut) return false
      mapping.maintenanceRetryTurn = (mapping.totalTurns || 0) + 1
      state.contextHealth = { ...state.contextHealth, status: 'deferred' }
      audit('context-maintenance-cancelled', { umo: safeKey(umo), reason: isStopping() ? 'stopping' : 'incoming-message' })
      return true
    }
    const timeout = setTimeout(() => {
      job.timedOut = true
      controller.abort()
      try { Promise.resolve(agent.cancel?.({ kind: 'user' })).catch(() => {}) } catch { /* ignore */ }
    }, 120_000)
    timeout.unref?.()

    try {
      state.contextHealth = { ...state.contextHealth, status: 'saving-recovery' }
      const template = await readRecoveryTemplate(isGroupKey(umo))
      if (cancelled()) return { ok: false, reason: 'cancelled' }
      audit('context-maintenance-start', { umo: safeKey(umo), mode: force ? 'manual' : (idle ? 'idle' : 'before-reply'), beforeTokens: usage.used })
      agent.followup(createUserMessage(template))
      await agent.whenIdle()
      if (cancelled()) return { ok: false, reason: 'cancelled' }
      if (controller.signal.aborted || !state.checkpointSaved.has(umo)) return failed('recovery-not-saved')

      state.contextHealth = { ...state.contextHealth, status: 'compacting' }
      job.phase = 'compact'
      const execution = await runtime.execute(agent, '/compact', [], controller.signal)
      if (execution?.result?.kind !== 'success' && cancelled()) return { ok: false, reason: 'cancelled' }
      if (execution?.result?.kind !== 'success') return failed(execution ? 'native-compact-failed' : 'native-command-unavailable')

      mapping.turnsSinceCompact = 0
      mapping.maintenanceRetryTurn = (mapping.totalTurns || 0) + config.contextRetryTurns
      mapping.recallKeys = []
      mapping.selfStateKey = ''
      const after = readContextUsage(sessionId)
      state.contextHealth = {
        status: 'ok',
        lastSuccessAt: Date.now(),
        beforeTokens: usage.used ?? null,
        afterTokens: after.used ?? null,
      }
      audit('context-compact', {
        umo: safeKey(umo),
        ok: true,
        mode: force ? 'manual' : (idle ? 'idle' : 'before-reply'),
        beforeTokens: usage.used,
        afterTokens: after.used,
      })
      return { ok: true, beforeTokens: usage.used ?? null, afterTokens: after.used ?? null }
    } catch {
      if (cancelled()) return { ok: false, reason: 'cancelled' }
      return failed('maintenance-failed')
    } finally {
      clearTimeout(timeout)
      try { await agent.whenIdle() } catch { /* ignore */ }
      state.contextJobs.delete(umo)
      state.checkpointing.delete(umo)
      state.checkpointSaved.delete(umo)
      pendingReply.delete(umo)
      state.pendingFiles.delete(umo)
      await persistSessions()
    }
  }

  scheduleNightly({ onRun, onStartupCleanup }) {
    if (this.memoryTimer) return
    onStartupCleanup?.().catch(() => {})
    const scheduleNext = () => {
      const now = new Date()
      const next = new Date(now)
      next.setHours(3, 0, 0, 0)
      if (next <= now) next.setDate(next.getDate() + 1)
      this.memoryTimer = setTimeout(() => {
        onRun?.()
        scheduleNext()
      }, next.getTime() - now.getTime())
      this.memoryTimer.unref?.()
    }
    scheduleNext()
  }

  stopAll() {
    const { state } = this.deps
    for (const timer of state.contextTimers.values()) clearTimeout(timer)
    state.contextTimers.clear()
    for (const umo of [...state.contextJobs.keys()]) this.cancelIdle(umo, true)
    if (this.memoryTimer) { clearTimeout(this.memoryTimer); this.memoryTimer = null }
  }
}
