/**
 * Роли-линзы, локальная телеметрия и расчёт парного A/B.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { makeTestDir } from '../tmp.mjs'
import { ROLE_IDS, ROLES, selectRoleLenses } from '../../lib/opinions.js'
import { attachTelemetry, recordTelemetry, resetTelemetryState } from '../../lib/telemetry.js'
import { evaluateAb, MIN_TASKS } from '../../bench/ab-compare.mjs'
import { buildStageMessage } from '../../lib/index.js'

export async function run({ test }) {
  await test('roles: llm в словаре, линзы выбираются по триггерам, малый план без ролей', () => {
    assert.ok(ROLE_IDS.includes('llm'))
    assert.match(ROLES.designer.focus, /контракт/u)
    assert.deepEqual(selectRoleLenses({ specText: 'FR-001\nFR-002', quick: false }), [])
    const big = {
      specText: 'FR-001\nFR-002\nFR-003\nмодель LLM и промпты, интерфейс и данные',
      techText: 'архитектура и контракты',
      tasksText: 'Slice 1\nSlice 2\nSlice 3',
    }
    const lenses = selectRoleLenses(big)
    assert.ok(lenses.includes('analyst'))
    assert.ok(lenses.includes('llm'))
    assert.ok(lenses.includes('designer'))
    assert.ok(lenses.includes('techlead'))
    assert.deepEqual(selectRoleLenses({ ...big, quick: true }), [])
    assert.deepEqual(selectRoleLenses({ ...big, roles: 'qa,llm' }), ['qa', 'llm'])
  })

  await test('roles: сообщение plan для существенного плана содержит ролевые обзоры', async () => {
    const specText = `${'### FR-001 — x\n- [ ] AC-001 — When a, then b.\n'.repeat(3)}\nмодель и промпты\n${'x'.repeat(4200)}`
    const message = await buildStageMessage({
      stage: 'plan',
      specDir: 'context/spec/001-demo',
      topic: 'Демо',
      specsDir: 'context/spec',
      specText,
      roleLenses: true,
      quick: false,
    })
    assert.match(message, /## Ролевые обзоры/u)
    assert.match(message, /`llm`/u)
  })

  await test('telemetry: выключена по умолчанию, включённая считает повторные чтения', async () => {
    resetTelemetryState()
    const dir = await makeTestDir('dspec-telemetry-')
    try {
      assert.equal(recordTelemetry(dir, {}, { type: 'stage' }), false)
      assert.equal(existsSync(path.join(dir, '.dspec', 'telemetry.jsonl')), false)
      const listeners = {}
      const ctx = { on: (name, fn) => { listeners[name] = fn } }
      attachTelemetry(ctx, { telemetry: true })
      const agent = { session: { header: { id: 's', cwd: dir } } }
      const exec = { name: 'read', agent, arguments: { file_path: 'a.js' } }
      listeners['tools/result'](exec, { isError: false, content: [{ type: 'text', text: 'same' }] })
      listeners['tools/result'](exec, { isError: false, content: [{ type: 'text', text: 'same' }] })
      const lines = (await readFile(path.join(dir, '.dspec', 'telemetry.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
      assert.equal(lines.length, 2)
      assert.equal(lines[1].repeated, true)
      assert.equal(JSON.stringify(lines).includes('same'), false, 'содержимое файла попало в телеметрию')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('A/B: 12 пар, пороги плана и рекомендация отключить необъяснённые опции', async () => {
    const task = (index, overrides = {}) => ({
      id: `t${index}`,
      base: { steps: 10, billed: 1000, durationMs: 1000, reads: 20, repeatedReads: 4, rerunChecks: 1, acFirstPass: true, defects: 0 },
      treat: { steps: 7, billed: 1050, durationMs: 900, reads: 20, repeatedReads: 1, rerunChecks: 0, acFirstPass: true, defects: 0 },
      ...overrides,
    })
    assert.equal(MIN_TASKS, 12)
    const good = evaluateAb(Array.from({ length: 12 }, (_, index) => task(index)))
    assert.equal(good.pass, true)
    assert.equal(good.recommended.projectMap, true)
    const badTasks = Array.from({ length: 12 }, (_, index) => task(index, {
      treat: { steps: 10, billed: 2000, durationMs: 2000, reads: 20, repeatedReads: 5, rerunChecks: 2, acFirstPass: false, defects: 1 },
    }))
    const bad = evaluateAb(badTasks)
    assert.equal(bad.pass, false)
    assert.equal(bad.recommended.projectMap, false)
    const tasks = JSON.parse(await readFile(new URL('../../bench/ab-tasks.json', import.meta.url), 'utf8'))
    assert.equal(tasks.tasks.length >= 12, true)
  })
}
