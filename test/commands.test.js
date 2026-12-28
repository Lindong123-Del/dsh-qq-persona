import { test } from 'node:test'
import assert from 'node:assert/strict'

import { executeMasterCommand, parseMasterCommand, parseModelSpec } from '../lib/commands.js'

test('commands: parseMasterCommand 只识别已知控制命令，不误杀感叹号口语', () => {
  assert.deepEqual(parseMasterCommand('!status'), { name: 'status', args: [] })
  assert.deepEqual(parseMasterCommand('！PANIC'), { name: 'panic', args: [] })
  assert.deepEqual(parseMasterCommand('!model group demo-provider/deepseek-v4'), { name: 'model', args: ['group', 'demo-provider/deepseek-v4'] })
  assert.equal(parseMasterCommand('!??'), null)
  assert.equal(parseMasterCommand('！真的假的'), null)
  assert.equal(parseMasterCommand('status'), null)
})

test('commands: parseModelSpec 校验 provider/model 格式', () => {
  assert.deepEqual(parseModelSpec('demo-provider/deepseek-v4.1-flash'), { provider: 'demo-provider', model: 'deepseek-v4.1-flash' })
  assert.equal(parseModelSpec('badformat'), null)
  assert.equal(parseModelSpec('/onlymodel'), null)
  assert.equal(parseModelSpec('onlyprovider/'), null)
})

test('commands: executeMasterCommand 覆盖 status/stop/panic/resume/model/compact', async () => {
  let panic = false
  let stoppedCalls = 0
  const models = { private: { provider: 'demo-provider', model: 'v4.1' }, group: null, proactive: null, compact: null }
  const deps = {
    umo: 'qq:private:10001',
    getStatusSnapshot: async () => ({
      panic,
      wsConnected: true,
      qqOnline: true,
      totalTurns: 5,
      turnsSinceCompact: 2,
      usedTokens: 3200,
      compactStatus: 'ok',
      memoryReady: true,
      groupMemoryReady: true,
    }),
    stopActive: async () => { stoppedCalls += 1; return 2 },
    setPanic: async (val) => { panic = val },
    getModels: () => models,
    setModelOverride: async (scope, spec) => { models[scope] = spec },
    resetModelOverrides: async (scope) => { if (scope === 'all') models.group = null; else models[scope] = null },
    compactMaster: async () => ({ ok: true, beforeTokens: 9800, afterTokens: 2100 }),
  }

  const s1 = await executeMasterCommand(parseMasterCommand('!status'), deps)
  assert.match(s1, /运行中/)
  assert.match(s1, /已连接/)
  assert.match(s1, /demo-provider\/v4\.1/)

  const p1 = await executeMasterCommand(parseMasterCommand('!panic'), deps)
  assert.equal(panic, true)
  assert.equal(stoppedCalls, 1)
  assert.match(p1, /全局急停/)

  const r1 = await executeMasterCommand(parseMasterCommand('!resume'), deps)
  assert.equal(panic, false)
  assert.match(r1, /解除急停/)

  const m1 = await executeMasterCommand(parseMasterCommand('!model group openai/gpt-4o-mini'), deps)
  assert.deepEqual(models.group, { provider: 'openai', model: 'gpt-4o-mini' })
  assert.match(m1, /openai\/gpt-4o-mini/)

  const m2 = await executeMasterCommand(parseMasterCommand('!model reset'), deps)
  assert.equal(models.group, null)
  assert.match(m2, /恢复默认/)

  const c1 = await executeMasterCommand(parseMasterCommand('!compact'), deps)
  assert.match(c1, /9800 → 2100/)
})
