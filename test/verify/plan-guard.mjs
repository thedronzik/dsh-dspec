/**
 * Граница записи dspec: артефакты планирования можно, код и документацию
 * проекта — только после /dspec build. Проверяется синхронное решение guard,
 * ограниченное право project refresh и регистрация в жизненном цикле DSH.
 */

import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { makeTestDir } from '../tmp.mjs'

import { apply } from '../../lib/index.js'
import {
  clearProjectRefresh,
  clearReadOnlyTurn,
  grantCheckExecution,
  grantProjectRefresh,
  PLANNING_ARTIFACTS,
  planGuardReason,
  registerPlanGuard,
  setReadOnlyTurn,
} from '../../lib/plan-guard.js'
import { GOOD_SPEC } from './checks.mjs'

const SESSION = 'guard-sess'
const SPEC = '001-demo'

async function workspace({ stage = 'draft', sessionId = SESSION, state = true } = {}) {
  const dir = await makeTestDir('dspec-guard-')
  const specDir = path.join(dir, 'context', 'spec', SPEC)
  await mkdir(specDir, { recursive: true })
  await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
  await writeFile(path.join(dir, '.dspec', 'sessions', `${sessionId}.json`), JSON.stringify({ spec: SPEC }))
  if (state) await writeFile(path.join(specDir, 'state.json'), JSON.stringify(stage === '' ? {} : { stage }))
  return { dir, specDir }
}

function agent(dir, sessionId = SESSION) {
  return { session: { header: { id: sessionId, cwd: dir } } }
}

function reason(dir, name, args = {}, { sessionId = SESSION, config = {} } = {}) {
  return planGuardReason({ agent: agent(dir, sessionId), name, arguments: args }, { config })
}

export async function run({ test }) {
  await test('planGuard: без активной спеки и в working запись не ограничена', async () => {
    const free = await workspace({ sessionId: 'free-sess' })
    assert.equal(reason(free.dir, 'write', { file_path: 'lib/a.js' }, { sessionId: 'another' }), undefined)

    const working = await workspace({ stage: 'working' })
    assert.equal(reason(working.dir, 'write', { file_path: 'lib/a.js' }), undefined)
    assert.equal(reason(working.dir, 'pwsh', { command: 'npm test' }), undefined)
    assert.equal(reason(working.dir, 'subagent'), undefined)
  })

  await test('planGuard: в draft/ready разрешены только названные артефакты спеки', async () => {
    const { dir, specDir } = await workspace()
    for (const name of PLANNING_ARTIFACTS) {
      assert.equal(reason(dir, 'write', { file_path: path.join(specDir, name) }), undefined, name)
    }
    assert.equal(reason(dir, 'apply_patch', {
      input: `*** Begin Patch\n*** Add File: context/spec/${SPEC}/tasks.md\n+x\n*** End Patch`,
    }), undefined)
    assert.equal(reason(dir, 'todo_write'), undefined)
    assert.equal(reason(dir, 'read', { file_path: 'README.md' }), undefined)
  })

  await test('planGuard: код, документация и служебные файлы в планировании закрыты', async () => {
    const { dir, specDir } = await workspace()
    for (const file of ['README.md', 'docs/guide.md', 'lib/a.js', 'package.json', 'request.md', 'state.json', 'verification-report.md', 'notes.md']) {
      const target = ['request.md', 'state.json', 'verification-report.md', 'notes.md'].includes(file)
        ? path.join(specDir, file)
        : path.join(dir, file)
      assert.match(reason(dir, 'write', { file_path: target }), /менять нельзя/u, file)
    }
    assert.match(reason(dir, 'edit', { file_path: `context/spec/${SPEC}/../escape.md` }), /менять нельзя/u)
    assert.match(reason(dir, 'apply_patch', {
      input: `*** Begin Patch\n*** Update File: README.md\n*** Update File: context/spec/${SPEC}/tasks.md\n*** End Patch`,
    }), /README\.md/u)
  })

  await test('planGuard: shell, программы и субагенты в планировании запрещены', async () => {
    const { dir } = await workspace()
    for (const name of ['pwsh', 'bash', 'run_code', 'cua_run_code', 'computer_use']) {
      assert.match(reason(dir, name, { command: 'git diff' }), /закрыты/u, name)
    }
    for (const name of ['subagent', 'subagent_fork', 'send_message']) {
      assert.match(reason(dir, name), /субагентам закрыты/u, name)
    }
  })

  await test('planGuard: PROJECT.md и архитектура — только по ограниченному refresh', async () => {
    clearProjectRefresh()
    const sessionId = 'guard-refresh'
    const { dir } = await workspace({ sessionId })
    const project = path.join(dir, 'PROJECT.md')
    assert.match(reason(dir, 'write', { file_path: project }, { sessionId }), /менять нельзя/u)
    grantProjectRefresh(sessionId)
    try {
      assert.equal(reason(dir, 'write', { file_path: project }, { sessionId }), undefined)
      assert.match(reason(dir, 'write', { file_path: 'context/architecture.md' }, { sessionId }), /менять нельзя/u)
      assert.match(reason(dir, 'write', { file_path: 'README.md' }, { sessionId }), /менять нельзя/u)
      assert.match(reason(dir, 'pwsh', { command: 'echo' }, { sessionId }), /закрыты/u)
    } finally {
      clearProjectRefresh(sessionId)
    }
    assert.match(reason(dir, 'write', { file_path: project }, { sessionId }), /менять нельзя/u)
  })

  await test('planGuard: review/done не дают писать артефакты, unknown закрывает запись', async () => {
    for (const stage of ['review', 'done']) {
      const { dir, specDir } = await workspace({ stage })
      assert.match(reason(dir, 'write', { file_path: path.join(specDir, 'tasks.md') }), /менять нельзя/u)
    }
    const unknown = await workspace({ state: false })
    assert.match(reason(unknown.dir, 'write', { file_path: path.join(unknown.specDir, 'tasks.md') }), /менять нельзя/u)
  })

  await test('planGuard: регистрация в tools и снятие refresh по turn/end', async () => {
    clearProjectRefresh()
    const sessionId = 'guard-events'
    const { dir } = await workspace({ sessionId })
    let guard
    let listener
    registerPlanGuard({
      inject: (deps, callback) => {
        if (deps.includes('tools')) callback({ tools: { guard: (fn) => { guard = fn } } })
      },
      on: (name, fn) => {
        if (name === 'session/event') listener = fn
      },
    }, {})
    assert.equal(typeof guard, 'function')
    grantProjectRefresh(sessionId)
    assert.equal(guard({ agent: agent(dir, sessionId), name: 'write', arguments: { file_path: 'PROJECT.md' } }), undefined)
    listener({ header: { id: sessionId } }, { type: 'turn/end' })
    assert.match(guard({ agent: agent(dir, sessionId), name: 'write', arguments: { file_path: 'PROJECT.md' } }), /менять нельзя/u)
  })

  await test('planGuard: /dspec project refresh выдаёт право через реальную команду', async () => {
    clearProjectRefresh()
    const sessionId = 'guard-command'
    const { dir } = await workspace({ sessionId })
    let handler
    let guard
    apply({
      get: () => undefined,
      effect: () => () => {},
      on: () => {},
      inject: (deps, callback) => {
        if (deps.includes('tools')) callback({ tools: { guard: (fn) => { guard = fn } } })
      },
      systemPrompt: { section: () => {} },
      commands: { register: (definition) => { handler = definition.handler } },
    }, {})
    const invocation = {
      rawInput: 'project refresh',
      agent: { session: { header: { id: sessionId, cwd: dir } }, followup: async () => true },
    }
    const result = await handler(invocation)
    assert.equal(result.kind, 'success')
    assert.equal(guard({ agent: invocation.agent, name: 'write', arguments: { file_path: 'PROJECT.md' } }), undefined)
    assert.match(guard({ agent: invocation.agent, name: 'write', arguments: { file_path: 'README.md' } }), /менять нельзя/u)
    clearProjectRefresh(sessionId)
  })

  await test('planGuard: первый /dspec new может создать отсутствующий PROJECT.md', async () => {
    clearProjectRefresh()
    const sessionId = 'guard-new'
    const dir = await makeTestDir('dspec-guard-new-')
    let handler
    let guard
    apply({
      get: () => undefined,
      effect: () => () => {},
      on: () => {},
      inject: (deps, callback) => {
        if (deps.includes('tools')) callback({ tools: { guard: (fn) => { guard = fn } } })
      },
      systemPrompt: { section: () => {} },
      commands: { register: (definition) => { handler = definition.handler } },
    }, {})
    const invocation = {
      rawInput: 'new Новая спека',
      agent: { session: { header: { id: sessionId, cwd: dir } }, followup: async () => true },
    }
    const result = await handler(invocation)
    assert.equal(result.kind, 'success')
    assert.equal(guard({ agent: invocation.agent, name: 'write', arguments: { file_path: 'PROJECT.md' } }), undefined)
    assert.match(guard({ agent: invocation.agent, name: 'write', arguments: { file_path: 'README.md' } }), /менять нельзя/u)
    clearProjectRefresh(sessionId)
  })

  await test('planGuard: промпты плана не пишут проект, build не противоречит делегированию', async () => {
    const prompt = (name) => readFile(new URL(`../../prompts/${name}`, import.meta.url), 'utf8')
    const kernel = await prompt('_kernel.md')
    const plan = await prompt('plan.md')
    const build = await prompt('build.md')
    assert.match(kernel, /Право записи в проект даёт только `working` после `\/dspec build`/u)
    assert.match(kernel, /«можешь менять код» его не заменяют/u)
    assert.match(plan, /Код, тесты, конфиги и документацию проекта не меняй/u)
    assert.match(plan, /Свободный текст «можешь менять код» —\nматериал плана, не разрешение/u)
    assert.doesNotMatch(build, /Ты код не пишешь/u)
    assert.match(build, /Право записи есть у этого запуска и его исполнителей/u)
  })

  await test('planGuard: вычисленный review закрывает запись, битый указатель — fail-closed', async () => {
    const { dir, specDir } = await workspace({ stage: 'working' })
    await writeFile(path.join(specDir, 'functional-spec.md'), GOOD_SPEC)
    await writeFile(path.join(specDir, 'technical-considerations.md'), '# tech')
    await writeFile(path.join(specDir, 'tasks.md'), '- [x] **Slice 1: x [FR-001,FR-002,FR-003]**\n  - [x] T-001 — тест [Agent: reviewer]\n')
    await writeFile(path.join(specDir, 'verification-report.md'), '# report\n')
    assert.match(reason(dir, 'write', { file_path: 'lib/a.js' }), /менять нельзя/u)
    await writeFile(path.join(dir, '.dspec', 'sessions', `${SESSION}.json`), '{broken')
    assert.match(reason(dir, 'write', { file_path: 'lib/a.js' }), /менять нельзя/u)
  })

  await test('planGuard: opinion только читает, субагент наследует запрет родителя', async () => {
    const dir = (await workspace()).dir
    setReadOnlyTurn(SESSION)
    try {
      assert.match(reason(dir, 'write', { file_path: `context/spec/${SPEC}/tasks.md` }), /opinion/u)
      assert.match(reason(dir, 'pwsh', { command: 'echo' }), /opinion/u)
    } finally {
      clearReadOnlyTurn(SESSION)
    }
    const child = { session: { header: { id: 'child-sess', cwd: dir, parentSession: SESSION } } }
    assert.match(planGuardReason({ agent: child, name: 'write', arguments: { file_path: 'lib/a.js' } }), /менять нельзя/u)
    assert.match(planGuardReason({ agent: child, name: 'pwsh', arguments: { command: 'echo' } }), /закрыты/u)
  })

  await test('planGuard: grant проверок открывает только вложенный shell и отзывается', async () => {
    const dir = (await workspace({ sessionId: 'guard-check' })).dir
    const agent = { session: { header: { id: 'guard-check', cwd: dir } } }
    const release = grantCheckExecution('guard-check', { prefix: 'outer:' })
    try {
      assert.equal(planGuardReason({ agent, name: 'pwsh', arguments: { command: 'npm test' }, callId: 'outer:1' }), undefined)
      assert.match(planGuardReason({ agent, name: 'pwsh', arguments: { command: 'npm test' }, callId: 'other:1' }), /закрыты/u)
      assert.match(planGuardReason({ agent, name: 'write', arguments: { file_path: 'lib/a.js' }, callId: 'outer:2' }), /менять нельзя/u)
    } finally {
      release()
    }
    assert.match(planGuardReason({ agent, name: 'pwsh', arguments: { command: 'npm test' }, callId: 'outer:3' }), /закрыты/u)
  })
}
