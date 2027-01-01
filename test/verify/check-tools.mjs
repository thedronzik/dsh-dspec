/**
 * Пакетные проверки: DAG, кеш по входам, FAIL не кешируется, dspec_check
 * принимает только ID утверждённого плана и исполняет через конвейер DSH.
 */

import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { makeTestDir } from '../tmp.mjs'
import { affectedChecks, contractLayers, selectChecks, buildCheckKey } from '../../lib/check-dag.js'
import { runChecks, resetCheckCache } from '../../lib/check-runner.js'
import { artifactsHash } from '../../lib/approval.js'
import { registerDsTools } from '../../lib/dspec-tools.js'

const SPEC = '### FR-001 — Экспорт\n- [ ] AC-001 — When запущен, then работает.\n'
const PLAN = {
  version: 1,
  context: [],
  checks: [
    { id: 'c1', command: 'echo one', cwd: '.', inputs: ['package.json'], dependsOn: [], refs: ['AC-001'], parallelSafe: false },
    { id: 'c2', command: 'echo two', cwd: '.', inputs: ['package.json'], dependsOn: ['c1'], refs: ['AC-001'], parallelSafe: false },
  ],
}

function fakeHost({ failIds = new Set(), calls = [] } = {}) {
  const ctx = {
    tools: {
      get: () => undefined,
      execute: async ({ calls: batch }) => {
        const call = batch[0]
        calls.push(call)
        const id = String(call.id)
        const failed = [...failIds].some((item) => id.includes(item))
        return {
          results: [{
            callId: call.id,
            result: failed
              ? { isError: true, content: [{ type: 'text', text: 'failed test' }], error: { info: { code: 'FAIL' } } }
              : { isError: false, content: [{ type: 'text', text: 'ok' }], value: { exitCode: 0 } },
          }],
        }
      },
    },
  }
  return { ctx, calls }
}

async function setup() {
  const dir = await makeTestDir('dspec-checks-')
  const specDir = path.join(dir, 'context', 'spec', '001-demo')
  await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
  await mkdir(specDir, { recursive: true })
  await writeFile(path.join(dir, 'package.json'), '{"name":"demo"}')
  await writeFile(path.join(dir, '.dspec', 'sessions', 'sess.json'), JSON.stringify({ spec: '001-demo' }))
  await writeFile(path.join(specDir, 'functional-spec.md'), SPEC)
  await writeFile(path.join(specDir, 'technical-considerations.md'), '# tech')
  await writeFile(path.join(specDir, 'tasks.md'), '- [x] **Slice 1: x [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n')
  await writeFile(path.join(specDir, 'execution-plan.json'), JSON.stringify(PLAN, null, 2))
  return { dir, specDir }
}

export async function run({ test }) {
  await test('checkDag: слои, выбор с зависимостями, цикл и неизвестный ID', () => {
    assert.deepEqual(contractLayers(PLAN.checks).layers, [['c1'], ['c2']])
    assert.equal(selectChecks(PLAN, ['c2']).contract.map((node) => node.id).join(','), 'c1,c2')
    assert.equal(selectChecks(PLAN, ['nope']).ok, false)
    const cyclic = [
      { ...PLAN.checks[0], id: 'a', dependsOn: ['b'] },
      { ...PLAN.checks[0], id: 'b', dependsOn: ['a'] },
    ]
    const cycle = contractLayers(cyclic)
    assert.equal(cycle.ok, false)
    const key1 = buildCheckKey({ node: PLAN.checks[0], platform: 'p', arch: 'a', runtime: 'r', inputs: { 'a': '1' }, dependencies: {} })
    const key2 = buildCheckKey({ node: PLAN.checks[0], platform: 'p', arch: 'a', runtime: 'r', inputs: { 'a': '2' }, dependencies: {} })
    assert.notEqual(key1, key2)
    assert.deepEqual(affectedChecks(PLAN, ['package.json']), ['c1', 'c2'])
    assert.deepEqual(affectedChecks(PLAN, ['README.md']), [])
  })

  await test('checkRunner: успех кешируется, изменение входа и FAIL не кешируются, force игнорирует кеш', async () => {
    resetCheckCache()
    const { dir, specDir } = await setup()
    try {
      const first = fakeHost()
      const run1 = await runChecks({ ctx: first.ctx, agent: { session: { header: { id: 'sess', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess' })
      assert.equal(run1.ok, true)
      assert.equal(first.calls.length, 2)
      const second = fakeHost()
      const run2 = await runChecks({ ctx: second.ctx, agent: { session: { header: { id: 'sess', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess' })
      assert.equal(run2.results.every((item) => item.cached), true)
      assert.equal(second.calls.length, 0)
      // Кэш переживает новый процесс/сессию: memory reset не запускает команду.
      resetCheckCache()
      const restarted = fakeHost()
      const afterRestart = await runChecks({ ctx: restarted.ctx, agent: { session: { header: { id: 'sess2', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess2' })
      assert.equal(afterRestart.results.every((item) => item.cached), true)
      assert.equal(restarted.calls.length, 0, 'успешная проверка не пережила рестарт')
      await writeFile(path.join(dir, 'package.json'), '{"name":"demo2"}')
      const third = fakeHost()
      await runChecks({ ctx: third.ctx, agent: { session: { header: { id: 'sess', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess' })
      assert.equal(third.calls.length, 2, 'смена входа не перезапустила обе проверки')
      const failing = fakeHost({ failIds: new Set(['c1']) })
      const fail1 = await runChecks({ ctx: failing.ctx, agent: { session: { header: { id: 'sess', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess', force: true })
      assert.equal(fail1.ok, false)
      assert.equal(fail1.results.find((item) => item.id === 'c2').status, 'blocked')
      const failAgain = fakeHost({ failIds: new Set(['c1']) })
      await runChecks({ ctx: failAgain.ctx, agent: { session: { header: { id: 'sess', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess' })
      assert.equal(failAgain.calls.length, 1, 'FAIL не должен кешироваться')
      const forced = fakeHost()
      await runChecks({ ctx: forced.ctx, agent: { session: { header: { id: 'sess', cwd: dir } } }, workspace: dir, specDir, plan: PLAN, specText: SPEC, sessionId: 'sess', force: true })
      assert.equal(forced.calls.length, 2, 'финальный прогон обязан игнорировать кеш')
      const logs = await import('node:fs/promises').then((fs) => fs.readdir(path.join(dir, '.dspec', 'check-logs', '001-demo')))
      assert.ok(logs.some((name) => name.startsWith('c1-')))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('dspec_check: только утверждённый контракт, понятные отказы и успех', async () => {
    resetCheckCache()
    const { dir, specDir } = await setup()
    try {
      const stateFile = path.join(specDir, 'state.json')
      const hash = await artifactsHash(specDir)
      await writeFile(stateFile, JSON.stringify({ stage: 'working', approvalHash: hash, approvedAt: new Date().toISOString() }))
      const tools = new Map()
      const host = fakeHost()
      registerDsTools({
        inject: (names, fn) => {
          if (!names.includes('tools')) return
          fn({ tools: {
            register: (definition) => tools.set(definition.name, definition),
            get: () => undefined,
            execute: host.ctx.tools.execute,
          } })
        },
      }, {})
      const agent = { session: { header: { id: 'sess', cwd: dir } } }
      const allowed = await tools.get('dspec_check').execute({ ids: ['c1'] }, { agent, callId: 'call-1', signal: new AbortController().signal })
      assert.equal(allowed.ok, true, allowed.text)
      await writeFile(stateFile, JSON.stringify({ stage: 'working', approvalHash: 'old', approvedAt: new Date().toISOString() }))
      const stale = await tools.get('dspec_check').execute({ ids: ['c1'] }, { agent, callId: 'call-2', signal: new AbortController().signal })
      assert.equal(stale.ok, false)
      assert.match(stale.text, /устарело|не одобрен/u)
      const unknown = await tools.get('dspec_check').execute({ ids: ['nope'] }, { agent, callId: 'call-3', signal: new AbortController().signal })
      assert.equal(unknown.ok, false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('accept: финальный прогон контракта игнорирует кеш и закрывает Г2 при FAIL', async () => {
    resetCheckCache()
    const { dir, specDir } = await setup()
    try {
      await writeFile(path.join(specDir, 'verification-report.md'), [
        '| FR | AC | Проверка | Доказательство | Статус |',
        '|---|---|---|---|---|',
        '| FR-001 | AC-001 | тест | `node test` → OK | PASS |',
      ].join('\n'))
      const hash = await artifactsHash(specDir)
      await writeFile(path.join(specDir, 'state.json'), JSON.stringify({
        stage: 'working', approvalHash: hash, approvedAt: new Date().toISOString(),
      }))
      let handler
      const failing = fakeHost({ failIds: new Set(['c1']) })
      const { apply } = await import('../../lib/index.js')
      apply({
        get: () => undefined,
        effect: () => () => {},
        on: () => {},
        inject: (names, fn) => {
          if (names.includes('tools')) fn({ tools: { register: () => {}, get: () => undefined, execute: failing.ctx.tools.execute } })
        },
        systemPrompt: { section: () => {} },
        commands: { register: (definition) => { handler = definition.handler } },
      }, {})
      const agent = { session: { header: { id: 'sess', cwd: dir } }, followup: async () => true }
      const out = await handler({ rawInput: 'accept', agent })
      assert.equal(out.kind, 'error', out.text)
      assert.match(out.text, /финальный прогон проверок не пройден/u)
      assert.equal(failing.calls.length, 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
