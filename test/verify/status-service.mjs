/**
 * Host-сервис `dspecStatus`: регистрация через `ctx.provide`, версия и
 * возможности, `list`/`get` по id/slug/dir, пустой каталог, битый state,
 * чужие элементы, переименованные каталоги, неоднозначные/отсутствующие
 * ссылки, строго read-only вызовы и конкурентность.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../../lib/index.js'
import { createStatusService } from '../../lib/status-service.js'
import { CAPABILITIES, CONTRACT_VERSION } from '../../lib/status-contract.js'

const SPECS_DIR = 'context/spec'

/** Подделка DSH: перехватывает service registration в `provide`. */
function hostOf() {
  const host = { provided: {}, getCalls: [] }
  apply({
    get: (name) => { host.getCalls.push(name); return undefined },
    effect: () => () => {},
    on: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
    commands: { register: () => {} },
    provide: (name, service) => { host.provided[name] = service },
  }, {})
  return host
}

/** Рекурсивный отпечаток workspace: пути, размер, mtime, sha256 содержимого. */
async function treeDigest(root) {
  const out = []
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      const rel = `${prefix}${entry.name}`
      const info = await lstat(full)
      if (info.isDirectory()) {
        out.push(`D ${rel} ${info.mtimeMs}`)
        await walk(full, `${rel}/`)
      } else {
        const hash = createHash('sha256').update(await readFile(full)).digest('hex').slice(0, 16)
        out.push(`F ${rel} ${info.size} ${info.mtimeMs} ${hash}`)
      }
    }
  }
  await walk(root, '')
  return out.join('\n')
}

/** Шапка корректной спеки. */
function specText(extra = '') {
  return [
    '# Functional Specification: Демо', '', '- **Topic:** Демо-тема', '- **Status:** Draft', '',
    '### FR-001 — Требование', '- [ ] AC-001 — When шаг, then результат.', extra, '',
  ].join('\n')
}

/** tasks.md: слайс с FR, тест-задачей и открытой задачей (для draft). */
const TASKS_DRAFT = '- [ ] **Slice 1: работа [FR-001]**\n  - [ ] T-001 — тест [Agent: reviewer]\n- [ ] T-002 — работа [Agent: coder]\n'

/** Записать спеку; возвращает её каталог. */
async function writeSpec(workspace, dir, { spec = specText(), tasks = TASKS_DRAFT, tech = true, report = null, state = null } = {}) {
  const specDir = path.join(workspace, SPECS_DIR, dir)
  await mkdir(specDir, { recursive: true })
  if (spec !== null) await writeFile(path.join(specDir, 'functional-spec.md'), spec, 'utf8')
  if (tasks !== null) await writeFile(path.join(specDir, 'tasks.md'), tasks, 'utf8')
  if (tech && tasks !== null) await writeFile(path.join(specDir, 'technical-considerations.md'), '# tech\n', 'utf8')
  if (report !== null) await writeFile(path.join(specDir, 'verification-report.md'), report, 'utf8')
  if (state !== null) {
    await writeFile(path.join(specDir, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state), 'utf8')
  }
  return specDir
}

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-svc-'))
  const service = createStatusService({})

  await test('AC-004, AC-007: apply регистрирует dspecStatus через ctx.provide с версией и capabilities', async () => {
    const host = hostOf()
    const service = host.provided.dspecStatus
    assert.ok(service !== undefined, 'ctx.provide не вызван с dspecStatus')
    assert.equal(typeof service.list, 'function')
    assert.equal(typeof service.get, 'function')
    assert.ok(Number.isInteger(service.contractVersion) && service.contractVersion >= 1)
    assert.equal(service.contractVersion, CONTRACT_VERSION)
    assert.ok(Array.isArray(service.capabilities))
    for (const capability of ['structured-blockers', 'structured-questions', 'report-freshness']) {
      assert.ok(service.capabilities.includes(capability), `нет capability ${capability}`)
    }
    assert.deepEqual(service.capabilities, [...CAPABILITIES])
    // Сервис не тянет ctx: в момент apply он не вызывал get.
    assert.deepEqual(host.getCalls, [], 'сервис не обращается к ctx.get')
    // Снимок из списка и из get несёт те же метаданные.
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-demo', { state: { stage: 'ready' } })
      const listed = await service.list(ws)
      assert.equal(listed.contractVersion, service.contractVersion)
      assert.deepEqual(listed.capabilities, service.capabilities)
      const got = await service.get(ws, '001-demo')
      assert.equal(got.contractVersion, service.contractVersion)
      assert.deepEqual(got.capabilities, service.capabilities)
      assert.equal(got.snapshot.contractVersion, service.contractVersion)
      assert.deepEqual(got.snapshot.capabilities, service.capabilities)
      assert.equal(listed.items[0].contractVersion, service.contractVersion)
      assert.deepEqual(listed.items[0].capabilities, service.capabilities)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-005, AC-006: list без каталога, get по id/slug/dir, неизвестная и неоднозначная ссылка', async () => {
    const ws = await workspace()
    try {
      // Каталога спек нет — пустой список без диагностик.
      assert.deepEqual(await service.list(ws), {
        contractVersion: CONTRACT_VERSION, capabilities: [...CAPABILITIES], items: [], diagnostics: [],
      })
      await writeSpec(ws, '001-alpha', { state: { stage: 'ready' } })
      await writeSpec(ws, '002-beta', { spec: specText(), state: { stage: 'draft' }, tasks: null, tech: false })
      // Ссылка по dir, basename, относительному пути, id и slug.
      for (const ref of ['001-alpha', `${SPECS_DIR}/001-alpha`, '001', 'alpha']) {
        const got = await service.get(ws, ref)
        assert.equal(got.snapshot?.id, '001', `ссылка «${ref}» должна найти 001-alpha`)
        assert.equal(got.snapshot?.slug, 'alpha')
      }
      // Отсутствующая ссылка — null и блокирующая lookup-not-found, без исключения.
      for (const ref of ['999-nope', '', '../etc/passwd', 'C:/Windows/win.ini']) {
        const got = await service.get(ws, ref)
        assert.equal(got.snapshot, null, `ссылка «${ref}» не должна давать снимок`)
        const diag = got.diagnostics.find((d) => d.code === 'lookup-not-found')
        assert.ok(diag, `ссылка «${ref}»: нет lookup-not-found`)
        assert.equal(diag.blocking, true)
        assert.equal(diag.category, 'lookup')
      }
      // Неверный тип workspace/ref — диагностика, без исключения.
      const badType = await service.get(ws, 42)
      assert.equal(badType.snapshot, null)
      assert.ok(badType.diagnostics.some((d) => d.blocking === true))
      // Неоднозначность: два каталога с одним id.
      await writeSpec(ws, '003-dup-a', { state: { id: '777', slug: 'dup-a', stage: 'draft' }, tasks: null, tech: false })
      await writeSpec(ws, '004-dup-b', { state: { id: '777', slug: 'dup-b', stage: 'draft' }, tasks: null, tech: false })
      const ambiguous = await service.get(ws, '777')
      assert.equal(ambiguous.snapshot, null)
      const ambDiag = ambiguous.diagnostics.find((d) => d.code === 'lookup-ambiguous')
      assert.ok(ambDiag, 'нет lookup-ambiguous')
      assert.equal(ambDiag.blocking, true)
      // slug тоже неоднозначный.
      await writeSpec(ws, '005-dup-s', { state: { id: '778', slug: 'dup-a', stage: 'draft' }, tasks: null, tech: false })
      const ambSlug = await service.get(ws, 'dup-a')
      assert.equal(ambSlug.snapshot, null)
      assert.ok(ambSlug.diagnostics.some((d) => d.code === 'lookup-ambiguous'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-005, AC-006: переименование каталога видно без кеша', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-before', { state: { stage: 'ready' } })
      await writeFile(path.join(ws, SPECS_DIR, '001-before', 'state.json'), JSON.stringify({ id: '777', slug: 'before', stage: 'ready' }), 'utf8')
      const listBefore = await service.list(ws)
      assert.equal(listBefore.items[0].dir, `${SPECS_DIR}/001-before`)
      // Переименование: новый dir, id и slug.
      await rename(path.join(ws, SPECS_DIR, '001-before'), path.join(ws, SPECS_DIR, '777-renamed'))
      await writeFile(path.join(ws, SPECS_DIR, '777-renamed', 'state.json'), JSON.stringify({ id: '777', slug: 'renamed', stage: 'ready' }), 'utf8')
      const listAfter = await service.list(ws)
      assert.equal(listAfter.items.length, 1)
      assert.equal(listAfter.items[0].dir, `${SPECS_DIR}/777-renamed`)
      assert.equal(listAfter.items[0].id, '777')
      assert.equal(listAfter.items[0].slug, 'renamed')
      for (const ref of ['777-renamed', `${SPECS_DIR}/777-renamed`, '777', 'renamed']) {
        const got = await service.get(ws, ref)
        assert.equal(got.snapshot?.dir, `${SPECS_DIR}/777-renamed`, `после переименования ref «${ref}»`)
      }
      // Старое имя больше не находится.
      const old = await service.get(ws, '001-before')
      assert.equal(old.snapshot, null)
      assert.ok(old.diagnostics.some((d) => d.code === 'lookup-not-found'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-005, AC-011: битый state и чужой каталог не роняют список', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-good', { state: { stage: 'ready' } })
      await writeSpec(ws, '002-broken', { state: '{не json' })
      // Чужой каталог без id и без префикса NNN- — диагностика, без снимка.
      await mkdir(path.join(ws, SPECS_DIR, 'notes'), { recursive: true })
      await writeFile(path.join(ws, SPECS_DIR, 'notes', 'readme.txt'), 'чужое', 'utf8')
      // Служебные каталоги пропускаются.
      await mkdir(path.join(ws, SPECS_DIR, '_archive'), { recursive: true })
      await mkdir(path.join(ws, SPECS_DIR, '.hidden'), { recursive: true })
      const result = await service.list(ws)
      assert.equal(result.contractVersion, CONTRACT_VERSION)
      assert.deepEqual(result.items.map((item) => item.id).sort(), ['001', '002'])
      const good = result.items.find((item) => item.id === '001')
      assert.equal(good.stage, 'ready')
      const broken = result.items.find((item) => item.id === '002')
      assert.equal(broken.stage, 'unknown')
      assert.ok(broken.blockers.some((b) => b.code === 'state-invalid' && b.blocking === true))
      assert.ok(result.diagnostics.some((d) => d.code === 'foreign-entry' && d.artifact.endsWith('notes')), 'нет диагностики чужого элемента')
      const lookup = await service.get(ws, '002')
      assert.equal(lookup.snapshot.stage, 'unknown')
      assert.ok(lookup.diagnostics.some((d) => d.code === 'state-invalid'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-008, AC-009, AC-010: list/get строго read-only и конкурентны', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-ready', { state: { stage: 'ready' } })
      await writeSpec(ws, '002-review', {
        tasks: '- [x] **Slice 1: работа [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n',
        report: '# Verification Report\n\n| FR | AC | Проверка | Доказательство | Статус |\n|---|---|---|---|---|\n| FR-001 | AC-001 | тест | `node test` → OK | PASS |\n',
        state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      // Журнал и указатель сессии, активная спека, конфиг и общий state.
      await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
      await writeFile(path.join(ws, '.dspec', 'state.json'), JSON.stringify({ spec: '002-review', stage: 'review' }), 'utf8')
      await writeFile(path.join(ws, '.dspec', 'config.json'), JSON.stringify({ evidence: 'required' }), 'utf8')
      await writeFile(path.join(ws, '.dspec', 'sessions', 's1.json'), JSON.stringify({ spec: '001-ready', session: { id: 's1', name: 'S' } }), 'utf8')
      await writeFile(path.join(ws, '.dspec', 'journal.log'), 'запись журнала\n', 'utf8')
      const before = await treeDigest(ws)
      const results = await Promise.all([
        service.list(ws), service.get(ws, '001'), service.get(ws, '002-review'),
        service.list(ws), service.get(ws, '001-ready'), service.get(ws, '002'),
        service.get(ws, 'missing'), service.list(ws),
      ])
      const after = await treeDigest(ws)
      assert.equal(after, before, 'файлы/mtime workspace изменились после list/get')
      // Последовательные вызовы дают те же данные.
      const again = await service.list(ws)
      assert.deepEqual(results[0], again, 'повторный list отличается от конкурентного')
      assert.deepEqual(results[3], results[0])
      assert.equal(results[1].snapshot.stage, 'ready')
      assert.equal(results[2].snapshot.stage, 'review')
      assert.equal(results[5].snapshot.stage, 'review')
      assert.equal(results[6].snapshot, null)
      for (const item of again.items) {
        assert.ok(item.blockers !== undefined && item.blockers !== null)
      }
      // Те же данные — у панели, /dspec status и сервиса (AC-001, AC-010).
      const dirs = (await readdir(path.join(ws, SPECS_DIR))).sort()
      assert.deepEqual(dirs, ['001-ready', '002-review'])
      assert.equal(results[1].snapshot.stage, results[4].snapshot.stage)
      assert.deepEqual(results[2].snapshot.blockers, (await service.get(ws, '002-review')).snapshot.blockers)
      // Legacy-состояние без state.json спеки берётся из сессии только в память:
      // снимок его видит, а state.json в каталоге спеки не появляется.
      await writeSpec(ws, '003-legacy', { state: null, tasks: '- [x] **Slice 1: работа [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n' })
      await writeFile(path.join(ws, '.dspec', 'sessions', 'legacy-session.json'), JSON.stringify({ spec: '003-legacy', stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: 'deadbeef' }), 'utf8')
      const beforeLegacy = await treeDigest(ws)
      const legacySnap = (await service.get(ws, '003-legacy')).snapshot
      assert.equal(legacySnap.stage, 'working')
      assert.ok(legacySnap.blockers.some((b) => b.code === 'approval-stale'))
      assert.equal(await treeDigest(ws), beforeLegacy, 'legacy-чтение изменило файлы')
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-009: сервис не имеет доступа к ctx/диалогам/модели и не вызывает commands', async () => {
    const source = await readFile(new URL('../../lib/status-service.js', import.meta.url), 'utf8')
    for (const forbidden of ['userQuestions', 'subagents', 'ctx.get', 'commands', 'runStage', 'buildStageMessage']) {
      assert.equal(source.includes(forbidden), false, `status-service.js: не должен упоминать ${forbidden}`)
    }
    const reader = await readFile(new URL('../../lib/status-reader.js', import.meta.url), 'utf8')
    for (const forbidden of ['readSessionState', 'writeSpecState', 'writeState', 'writeStateForSpec', 'migrateSpecState', 'writeFile', 'mkdir', 'rename', 'rm(', 'userQuestions', 'subagents', 'commands']) {
      assert.equal(reader.includes(forbidden), false, `status-reader.js: не должен упоминать ${forbidden}`)
    }
    // readSessionState может упоминаться только в комментарии-пояснении, не в коде.
    const readerCode = reader.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.equal(readerCode.includes('readSessionState'), false, 'status-reader.js: вызов readSessionState в коде')
    assert.ok(service.list && service.get)
    const keys = Object.keys(service)
    assert.deepEqual(keys.sort(), ['capabilities', 'contractVersion', 'get', 'list'])
  })
}
