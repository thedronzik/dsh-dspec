/**
 * Пул чтения dspec_context: лимиты, missing/changed/omitted, workspace-only,
 * отсутствие кеша содержимого; проверочный контракт входит в одобрение Г1.
 */

import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { makeTestDir } from '../tmp.mjs'
import { readContextPool, renderContextPool, resetContextPoolState } from '../../lib/context-pool.js'
import { artifactsHash } from '../../lib/approval.js'
import { registerDsTools } from '../../lib/dspec-tools.js'

export async function run({ test }) {
  await test('contextPool: читает один раз, даёт номера строк, sha256 и changed/missing', async () => {
    resetContextPoolState()
    const dir = await makeTestDir('dspec-context-')
    try {
      await writeFile(path.join(dir, 'a.js'), 'export function alpha() {\n  return 1\n}\nexport function beta() {\n  return 2\n}\n')
      const el = { path: 'a.js', symbol: 'alpha', reason: 'нужен alpha', refs: ['FR-001'] }
      const first = readContextPool(dir, [el, { ...el }], { sessionId: 's1' })
      assert.equal(first.items.length, 2)
      assert.equal(first.items[0].sha256.length, 64)
      assert.deepEqual(first.items[0].lines.map((line) => line.n), [1, 2, 3])
      assert.equal(first.items[0].changed, false)
      assert.equal(first.items[0].repeated, false)
      await writeFile(path.join(dir, 'a.js'), 'export function alpha() {\n  return 3\n}\n')
      const second = readContextPool(dir, [el], { sessionId: 's1' })
      assert.equal(second.items[0].changed, true, 'изменение файла не отмечено')
      const missing = readContextPool(dir, [{ path: 'nope.js', reason: 'x', refs: ['FR-001'] }], { sessionId: 's1' })
      assert.equal(missing.items[0].missing, true)
      assert.match(renderContextPool(first), /1: export function alpha/u)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('contextPool: лимиты откладывают в omitted, workspace-only и бинарники закрыты', async () => {
    resetContextPoolState()
    const dir = await makeTestDir('dspec-context-limits-')
    try {
      await writeFile(path.join(dir, 'big.txt'), `${'x\n'.repeat(300)}`)
      await writeFile(path.join(dir, 'bin.dat'), Buffer.from([1, 0, 2, 3]))
      const many = Array.from({ length: 13 }, (_, index) => ({ path: `f${index}.txt`, reason: 'r', refs: ['FR-001'] }))
      for (let index = 0; index < 13; index += 1) await writeFile(path.join(dir, `f${index}.txt`), `file ${index}\n`)
      const count = readContextPool(dir, many, { config: { contextMaxFiles: 12 }, sessionId: 's2' })
      assert.equal(count.omitted.some((item) => item.reason === 'count'), true)
      const lines = readContextPool(dir, [{ path: 'big.txt', reason: 'r', refs: ['FR-001'] }], { config: { contextMaxLines: 200 }, sessionId: 's2' })
      assert.equal(lines.items[0].omitted, 'lines')
      const binary = readContextPool(dir, [{ path: 'bin.dat', reason: 'r', refs: ['FR-001'] }], { sessionId: 's2' })
      assert.equal(binary.items[0].omitted, 'binary')
      const outside = readContextPool(dir, [{ path: '../escape.txt', reason: 'r', refs: ['FR-001'] }], { sessionId: 's2' })
      assert.equal(outside.items[0].omitted, 'outside')
      assert.equal(readContextPool(dir, [{ path: 'big.txt', range: [999, 1000], reason: 'r', refs: ['FR-001'] }], { sessionId: 's2' }).items[0].omitted, 'range')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('context tool: регистрируется, читает активную спеку и не пишет', async () => {
    resetContextPoolState()
    const dir = await makeTestDir('dspec-context-tool-')
    try {
      const specDir = path.join(dir, 'context', 'spec', '001-demo')
      await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
      await mkdir(specDir, { recursive: true })
      await writeFile(path.join(dir, '.dspec', 'sessions', 'sess.json'), JSON.stringify({ spec: '001-demo' }))
      await writeFile(path.join(specDir, 'state.json'), JSON.stringify({ stage: 'draft' }))
      await writeFile(path.join(specDir, 'functional-spec.md'), '### FR-001 — x\n- [ ] AC-001 — When a, then b.\n')
      await writeFile(path.join(dir, 'lib.js'), 'export const value = 1\n')
      const tools = new Map()
      registerDsTools({
        inject: (names, fn) => { if (names.includes('tools')) fn({ tools: { register: (definition) => tools.set(definition.name, definition) } }) },
      }, {})
      assert.deepEqual([...tools.keys()].sort(), ['dspec_check', 'dspec_context'])
      const agent = { session: { header: { id: 'sess', cwd: dir } } }
      const out = await tools.get('dspec_context').execute({
        elements: [{ path: 'lib.js', reason: 'точка входа', refs: ['FR-001'] }],
      }, { agent })
      assert.equal(out.ok, true)
      assert.match(out.text, /export const value = 1/u)
      assert.equal(out.items[0].path, 'lib.js')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('approval: проверочный контракт входит в одобрение, контекстные подсказки — нет', async () => {
    const dir = await makeTestDir('dspec-plan-approval-')
    try {
      for (const name of ['functional-spec.md', 'technical-considerations.md', 'tasks.md']) await writeFile(path.join(dir, name), name)
      const plan = {
        version: 1,
        context: [{ path: 'lib/a.js', reason: 'старое', refs: ['FR-001'] }],
        checks: [{ id: 'c1', command: 'npm test', cwd: '.', inputs: ['package.json'], dependsOn: [], refs: ['AC-001'], parallelSafe: false }],
      }
      await writeFile(path.join(dir, 'execution-plan.json'), JSON.stringify(plan))
      const initial = await artifactsHash(dir)
      plan.context[0].reason = 'новое навигационное пояснение'
      await writeFile(path.join(dir, 'execution-plan.json'), JSON.stringify(plan))
      assert.equal(await artifactsHash(dir), initial, 'контекст изменил одобрение')
      plan.checks[0].command = 'echo weaker'
      await writeFile(path.join(dir, 'execution-plan.json'), JSON.stringify(plan))
      assert.notEqual(await artifactsHash(dir), initial, 'ослабление проверок не изменило одобрение')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
