/**
 * Новый вход в dspec: new — новая спека, continue — продолжить существующую.
 * Проверяем чистый чат, выбор из списка, мастера входа и мягкое предупреждение
 * при смене спеки в чате, где уже есть переписка.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply, DEFAULTS } from '../../lib/index.js'
import { createSpec, readSessionState } from '../../lib/state.js'
import { actionSetFor } from '../../lib/panel.js'
import {
  CONTEXT_OPTION_CONTINUE,
  CONTEXT_OPTION_NEW_CHAT,
} from '../../lib/session-context.js'

const SPEC_TEXT = '# Functional Specification: {{TOPIC}}\n\n- **Status:** Draft\n\nFR-001 — требование.\nAC-001 — When да, then нет.\n'

function makeHost(answer) {
  let handler
  const asks = []
  const followups = []
  const ctx = {
    get: (name) => (name === 'userQuestions' && answer !== undefined
      ? { ask: async (request) => { asks.push(request); return answer(request) } }
      : undefined),
    effect: () => () => {},
    on: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
    commands: { register: (definition) => { handler = definition.handler } },
  }
  apply(ctx, {})
  const agent = (dir, events = []) => ({
    session: { header: { id: 'sess', cwd: dir }, snapshotEvents: () => events },
    followup: async (message) => { followups.push(message); return true },
  })
  return {
    asks,
    followups,
    run: (dir, rawInput, events = []) => handler({ rawInput, agent: agent(dir, events) }),
    agent,
  }
}

function answerFor(id, selected) {
  return { answers: [{ id, selected: selected === undefined ? [] : [selected], ...(typeof selected === 'object' ? selected : {}) }] }
}

async function workspaceWithSpecs(prefix, count = 2) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  const specs = []
  for (let index = 1; index <= count; index += 1) {
    const created = await createSpec(dir, 'context/spec', `Спека ${index}`, SPEC_TEXT)
    specs.push(created)
  }
  return { dir, specs }
}

export async function run({ test }) {
  await test('continue в чистом чате привязывает спеку без модели и без handoff', async () => {
    const { dir, specs } = await workspaceWithSpecs('dspec-continue-clean-')
    try {
      const host = makeHost()
      const out = await host.run(dir, `continue ${specs[1].dir}`)
      assert.equal(out.kind, 'success', out.text)
      assert.match(out.text, /Продолжаем: 002-/)
      assert.equal(host.asks.length, 0, 'чистый чат не должен спрашивать подтверждение')
      assert.equal(host.followups.length, 0, 'continue не запускает ход модели')
      assert.equal((await readSessionState(dir, DEFAULTS, 'sess')).spec, specs[1].dir)
      await assert.rejects(readFile(path.join(dir, 'context/spec', specs[0].dir, 'handoff.md')), (error) => error?.code === 'ENOENT')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('continue без id показывает список и привязывает выбранную', async () => {
    const { dir, specs } = await workspaceWithSpecs('dspec-continue-picker-')
    try {
      let chosen = ''
      const host = makeHost((request) => {
        if (request.questions[0].id !== 'dspec-continue') return undefined
        chosen = request.questions[0].options[0].label
        return answerFor('dspec-continue', chosen)
      })
      const out = await host.run(dir, 'continue')
      assert.equal(out.kind, 'success', out.text)
      assert.ok(chosen.includes('002'), `первой предлагается последняя незавершённая: ${chosen}`)
      assert.equal((await readSessionState(dir, DEFAULTS, 'sess')).spec, specs[1].dir)
      assert.equal(host.followups.length, 0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('continue в чате с перепиской предупреждает и по подтверждению выполняется', async () => {
    const { dir, specs } = await workspaceWithSpecs('dspec-continue-warn-')
    try {
      const events = [{ type: 'user/message' }, { type: 'assistant/message' }]
      const host = makeHost((request) => answerFor('dspec-context', CONTEXT_OPTION_CONTINUE))
      await host.run(dir, `continue ${specs[0].dir}`)
      const out = await host.run(dir, `switch ${specs[1].dir}`, events)
      assert.equal(out.kind, 'success', out.text)
      assert.match(out.text, /устарела — используйте \/dspec continue/)
      assert.equal(host.asks.length, 1, 'предупреждение должно быть задано до смены')
      assert.match(host.asks[0].questions[0].question, /уже есть переписка/)
      assert.equal(host.asks[0].questions[0].options[0].label, CONTEXT_OPTION_NEW_CHAT)
      assert.equal((await readSessionState(dir, DEFAULTS, 'sess')).spec, specs[1].dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('continue в чате с перепиской: выбор нового чата оставляет привязку', async () => {
    const { dir, specs } = await workspaceWithSpecs('dspec-continue-abort-')
    try {
      const events = [{ type: 'user/message' }]
      const host = makeHost((request) => answerFor('dspec-context', CONTEXT_OPTION_NEW_CHAT))
      await host.run(dir, `continue ${specs[0].dir}`)
      const out = await host.run(dir, `continue ${specs[1].dir}`, events)
      assert.equal(out.kind, 'success', out.text)
      assert.match(out.text, /Откройте новый чат/)
      assert.equal(host.asks.length, 1)
      assert.equal((await readSessionState(dir, DEFAULTS, 'sess')).spec, specs[0].dir, 'привязка не изменилась')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('new в чате с перепиской предупреждает, но по подтверждению создаёт спеку', async () => {
    const { dir, specs } = await workspaceWithSpecs('dspec-new-warn-', 1)
    try {
      const host = makeHost((request) => answerFor('dspec-context', CONTEXT_OPTION_CONTINUE))
      await host.run(dir, `continue ${specs[0].dir}`)
      const out = await host.run(dir, 'new Другая задача', [{ type: 'user/message' }])
      assert.equal(out.kind, 'success', out.text)
      assert.match(out.text, /Создано: context\/spec\/002-/)
      assert.equal(host.asks.length, 1)
      assert.match(host.asks[0].questions[0].question, /уже есть переписка/)
      assert.equal(host.followups.length, 1, 'после подтверждения планирование запускается')
      const state = await readSessionState(dir, DEFAULTS, 'sess')
      assert.notEqual(state.spec, specs[0].dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('голый /dspec в чистом чате спрашивает новую/продолжить и создаёт новую', async () => {
    const { dir } = await workspaceWithSpecs('dspec-entry-new-', 1)
    try {
      const host = makeHost((request) => {
        const id = request.questions[0].id
        if (id === 'dspec-entry') return answerFor(id, 'Начать новую спеку')
        if (id === 'dspec-topic') return { answers: [{ id, custom: 'Новая задача из мастера' }] }
        return undefined
      })
      const out = await host.run(dir, '')
      assert.equal(out.kind, 'success', out.text)
      assert.match(out.text, /Создано: context\/spec\/002-/)
      assert.equal(host.asks.length, 2)
      assert.match(host.asks[0].questions[0].options[0].label, /Начать новую/)
      assert.match(host.asks[0].questions[0].options[1].label, /Продолжить существующую/)
      assert.equal(host.followups.length, 1, 'новая спека запускает планирование')
      assert.equal((await readSessionState(dir, DEFAULTS, 'sess')).spec.startsWith('002-'), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('голый /dspec в привязанном чате показывает статус, а не мастер', async () => {
    const { dir, specs } = await workspaceWithSpecs('dspec-entry-bound-', 1)
    try {
      const host = makeHost(() => { throw new Error('вопрос не должен задаваться') })
      await host.run(dir, `continue ${specs[0].dir}`)
      const out = await host.run(dir, '', [{ type: 'user/message' }])
      assert.equal(out.kind, 'success', out.text)
      assert.equal(host.asks.length, 0)
      assert.match(out.text, /Активная:/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('матрица действий попапа: только допустимый шаг стадии', () => {
    assert.deepEqual(actionSetFor({ stage: 'draft' }), { primary: 'plan', available: ['plan', 'status'] })
    assert.deepEqual(actionSetFor({ stage: 'ready' }), { primary: 'build', available: ['build', 'status'] })
    assert.deepEqual(actionSetFor({ stage: 'working', report: 'r.md' }), { primary: 'build', available: ['build', 'status', 'report'] })
    assert.deepEqual(actionSetFor({ stage: 'review', report: 'r.md' }), { primary: 'accept', available: ['accept', 'status', 'report'] })
    assert.deepEqual(actionSetFor({ stage: 'review', report: 'r.md', reportStatuses: { fail: ['AC-1'] } }), { primary: 'report', available: ['status', 'report'] })
    assert.deepEqual(actionSetFor({ stage: 'review' }), { primary: 'status', available: ['status'] })
    assert.deepEqual(actionSetFor({ stage: 'done', report: 'r.md' }), { primary: null, available: ['status', 'report', 'finish'] })
  })
}
