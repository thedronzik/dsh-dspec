/**
 * S2 recheck: continue подтверждает привязку точным указателем нового чата,
 * не подменяет его старой сессией с тем же заголовком и идемпотентен.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { apply, DEFAULTS } from '../../lib/index.js'
import { createSpec, sessionStatePath, writeSessionState, writeSpecState } from '../../lib/state.js'
import { readSessionPointer } from '../../lib/spec-state.js'

const SPEC_TEXT = '# Functional Specification: {{TOPIC}}\n\n- **Status:** Draft\n\n### FR-001 — Требование\n- [ ] AC-001 — When шаг, then результат.\n'

function host() {
  let handler
  apply({
    get: () => undefined,
    effect: () => () => {},
    on: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
    commands: { register: (definition) => { handler = definition.handler } },
  }, {})
  const run = (dir, id, title, rawInput) => handler({
    rawInput,
    agent: {
      session: { header: { id, cwd: dir, title }, snapshotEvents: () => [] },
      followup: async () => true,
    },
  })
  return { run }
}

export async function run({ test, tmp }) {
  await test('S2: новый чат с тем же именем привязывается сам, старая сессия не подменяет его', async () => {
    const dir = await mkdtemp(path.join(tmp, 'dspec-continue-same-title-'))
    try {
      const spec = await createSpec(dir, DEFAULTS.specsDir, 'Заголовок', SPEC_TEXT)
      await writeSpecState(spec.specDir, { stage: 'review' })
      await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
      // Старая сессия с тем же заголовком уже привязана к этой спеке.
      await writeSessionState(dir, DEFAULTS, 'old-id', 'Заголовок', { spec: spec.dir })
      const oldPath = sessionStatePath(dir, 'old-id')
      const oldBefore = await readFile(oldPath, 'utf8')
      const h = host()
      const result = await h.run(dir, 'new-id', 'Заголовок', `continue ${spec.dir}`)
      assert.equal(result.kind, 'success', result.text)
      assert.equal(result.binding.bound, true)
      assert.equal(result.binding.reason, 'bound')
      assert.equal(result.binding.sessionId, 'new-id')
      assert.equal(result.binding.specId, spec.dir)
      assert.equal(result.binding.specDir, `context/spec/${spec.dir}`)
      assert.equal((await readSessionPointer(dir, 'new-id'))?.spec, spec.dir)
      assert.equal(await readFile(oldPath, 'utf8'), oldBefore, 'старый указатель изменён')
      assert.doesNotMatch(result.text, /уже активна/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('S2: повторный continue подтверждает тот же binding и не переписывает файл', async () => {
    const dir = await mkdtemp(path.join(tmp, 'dspec-continue-repeat-'))
    try {
      const spec = await createSpec(dir, DEFAULTS.specsDir, 'Повтор', SPEC_TEXT)
      await writeSpecState(spec.specDir, { stage: 'ready' })
      const h = host()
      const first = await h.run(dir, 'chat-1', 'Чат', `continue ${spec.dir}`)
      assert.equal(first.binding.reason, 'bound')
      const pointer = sessionStatePath(dir, 'chat-1')
      const old = new Date('2026-01-01T00:00:00.000Z')
      await utimes(pointer, old, old)
      const before = await stat(pointer)
      const second = await h.run(dir, 'chat-1', 'Чат', `continue ${spec.dir}`)
      const after = await stat(pointer)
      assert.equal(second.kind, 'success', second.text)
      assert.equal(second.binding.bound, true)
      assert.equal(second.binding.reason, 'already-bound')
      assert.equal(second.binding.sessionId, 'chat-1')
      assert.equal(after.mtimeMs, before.mtimeMs, 'идемпотентный continue перезаписал указатель')
      assert.equal((await stat(path.join(dir, '.dspec', 'sessions'))).isDirectory(), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('S2: ошибка записи возвращает bound=false и не меняет старую привязку', async () => {
    const dir = await mkdtemp(path.join(tmp, 'dspec-continue-fail-'))
    try {
      const spec = await createSpec(dir, DEFAULTS.specsDir, 'Сбой', SPEC_TEXT)
      await writeSpecState(spec.specDir, { stage: 'ready' })
      await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
      await writeSessionState(dir, DEFAULTS, 'old-id', 'Старая', { spec: spec.dir })
      const oldPath = sessionStatePath(dir, 'old-id')
      const oldBefore = await readFile(oldPath, 'utf8')
      // Каталог на месте файла нового указателя заставляет запись завершиться ошибкой.
      await mkdir(sessionStatePath(dir, 'new-id'), { recursive: true })
      const h = host()
      const result = await h.run(dir, 'new-id', 'Новая', `continue ${spec.dir}`)
      assert.equal(result.kind, 'error', result.text)
      assert.equal(result.binding.bound, false)
      assert.equal(result.binding.reason, 'write-failed')
      assert.equal(await readFile(oldPath, 'utf8'), oldBefore)
      assert.equal(await readSessionPointer(dir, 'new-id'), null, 'повреждённый указатель не должен считаться привязкой')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
