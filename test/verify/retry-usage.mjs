/** S8/S9: пустые ответы с ограниченным backoff и usage-сводка. */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

import {
  emptyResponseStep, isEmptyTurnEvent, createEmptyResponseGuard, EMPTY_RETRY_LIMIT,
} from '../../lib/empty-response.js'
import { attachTelemetry, claimPluginRetry, rememberStagePhase, resetTelemetryState, summarizeUsage, usageOfEvent } from '../../lib/telemetry.js'
import { usageCommand } from '../../lib/commands/usage.js'

export async function run({ test, tmp }) {
  await test('S8: пустой ход — ограниченный backoff и явная остановка после лимита', async () => {
    assert.equal(EMPTY_RETRY_LIMIT, 1)
    assert.deepEqual(emptyResponseStep({ attempts: 0 }), { action: 'retry', attempts: 1, delayMs: 1000 })
    assert.deepEqual(emptyResponseStep({ attempts: 1 }), { action: 'fail', attempts: 1, delayMs: 0 })
    assert.equal(isEmptyTurnEvent({ type: 'turn/end', message: { content: [] } }), true)
    assert.equal(isEmptyTurnEvent({ type: 'turn/end', message: { content: [{ type: 'text', text: 'ok' }] } }), false)
    assert.equal(isEmptyTurnEvent({ type: 'user/message', message: { content: [] } }), false)

    const events = []
    let retries = 0
    let failures = 0
    const guard = createEmptyResponseGuard({
      sleep: async () => {},
      limit: 1,
    })
    guard.schedule('s1', {
      retry: async () => { retries += 1; return true },
      fail: async () => { failures += 1 },
      record: (info) => events.push(info),
    })
    const event = { type: 'turn/end', message: { content: [] } }
    assert.equal((await guard.handle('s1', event)).action, 'retry')
    assert.equal((await guard.handle('s1', event)).action, 'fail')
    assert.equal(retries, 1)
    assert.equal(failures, 1)
    assert.deepEqual(events.map((item) => item.attempts), [1, 1])
  })

  await test('S9: usage по фазам/фичам, retry и мягкое превышение бюджета', async () => {
    resetTelemetryState()
    assert.deepEqual(usageOfEvent({ type: 'turn/end', usage: { input: 10, output: 5, cacheRead: 7 } }), {
      input: 10, output: 5, cacheRead: 7, billed: 15,
    })
    assert.equal(usageOfEvent({ type: 'turn/end' }), null)
    const dir = await mkdtemp(path.join(tmp, 'dspec-usage-'))
    try {
      await mkdir(path.join(dir, '.dspec'), { recursive: true })
      const lines = [
        { type: 'usage', spec: '001-a', phase: 'plan', input: 10, output: 5, cacheRead: 3, billed: 15 },
        { type: 'usage', spec: '001-a', phase: 'build', input: 100, output: 50, cacheRead: 30, billed: 150 },
        { type: 'usage', spec: '002-b', phase: 'build', input: 1, output: 1, cacheRead: 0, billed: 2 },
        { type: 'retry', spec: '001-a', kind: 'empty-response' },
        { type: 'retry', spec: '001-a', kind: 'TRANSPORT', origin: 'transport' },
      ].map((item) => JSON.stringify(item)).join('\n')
      await writeFile(path.join(dir, '.dspec', 'telemetry.jsonl'), `${lines}\n`, 'utf8')
      const summary = summarizeUsage(dir)
      assert.equal(summary.bySpec['001-a'].billed, 165)
      assert.equal(summary.bySpec['002-b'].billed, 2)
      assert.equal(summary.byPhase.plan.billed, 15)
      assert.equal(summary.byPhase.build.billed, 152)
      assert.equal(summary.retries['001-a'], 2)
      assert.equal(summary.retriesByOrigin.plugin['001-a'], 1)
      assert.equal(summary.retriesByOrigin.transport['001-a'], 1)
      assert.equal(claimPluginRetry(dir, '001-a'), true)
      assert.equal(claimPluginRetry(dir, '001-a'), false, 'второй plugin-retry на фичу запрещён')
      await writeFile(path.join(dir, '.dspec', 'config.json'), JSON.stringify({
        telemetry: true, budgetTokensPerFeature: 100, budgetTokensPerSpec: 160,
      }), 'utf8')
      const out = await usageCommand({ config: { configFile: '.dspec/config.json' } }, {}, { workspace: dir })
      assert.equal(out.kind, 'success')
      assert.match(out.text, /billed 165/)
      assert.match(out.text, /retry 2 \(plugin 1, transport 1\)/)
      assert.match(out.text, /Мягкие бюджеты превышены/)
      assert.match(out.text, /001-a: billed 165 > бюджета фичи 100/)
      assert.match(out.text, /001: billed 165 > бюджета спеки 160/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('S6: llm/retry пишется как transport, ревьюер наследует фичу и фазу review', async () => {
    resetTelemetryState()
    const dir = await mkdtemp(path.join(tmp, 'dspec-telemetry-origin-'))
    try {
      await mkdir(path.join(dir, '.dspec'), { recursive: true })
      await writeFile(path.join(dir, '.dspec', 'config.json'), JSON.stringify({ telemetry: true }), 'utf8')
      let listener
      attachTelemetry({ on: (name, fn) => { if (name === 'session/event') listener = fn } }, { configFile: '.dspec/config.json' })
      rememberStagePhase({ session: 'parent', spec: '001-a', stage: 'build' })
      const parent = { id: 'parent', header: { id: 'parent', cwd: dir } }
      const child = { id: 'child', header: { id: 'child', cwd: dir, parentSession: 'parent' } }
      listener(child, { type: 'subagent/descriptor', data: { label: 'Ревью diff' } })
      listener(parent, { type: 'llm/retry', data: { failure: { code: 'TRANSPORT' } } })
      listener(child, { type: 'turn/end', usage: { input: 10, output: 5, cacheRead: 0 } })
      const summary = summarizeUsage(dir)
      assert.equal(summary.retriesByOrigin.transport['001-a'], 1)
      assert.equal(summary.retriesByOrigin.plugin['001-a'] ?? 0, 0)
      assert.equal(summary.byPhase.review.billed, 15)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
