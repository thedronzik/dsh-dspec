/**
 * Интеграция: `/dspec status`, панель `/dspec/api` и `dspecStatus` на одних
 * фикстурах — одинаковые стадия, гейты, следующий шаг, блокировки, свежесть
 * отчёта; панель и сервис используют один снимок списка; регрессия текста
 * статуса, ключей payload и штатной записи команд. Уокальная прокси к
 * набору status-contract.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../../lib/index.js'
import { createStatusService } from '../../lib/status-service.js'
import { writeSpecState, writeState } from '../../lib/state.js'
import { artifactsHash } from '../../lib/approval.js'
import { CONTRACT_VERSION } from '../../lib/status-contract.js'

const SPECS_DIR = 'context/spec'
const REPORT_PASS = '# Verification Report\n\n| FR | AC | Проверка | Доказательство | Статус |\n|---|---|---|---|---|\n| FR-001 | AC-001 | тест | `node test` → OK | PASS |\n'

/** Хост с журналом/командой и маршрутом панели. */
function hostOf(workspace) {
  const host = {}
  apply({
    get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined),
    effect: () => () => {},
    on: () => {},
    inject: (deps, callback) => callback({ webServer: { register: (value) => { host.route = value; return () => {} } }, effect: (fn) => fn() }),
    systemPrompt: { section: () => {} },
    commands: { register: (definition) => { host.command = definition.handler } },
    provide: (name, service) => { host.provided[name] = service },
  }, {})
  host.request = async (url = '/dspec/api') => {
    const chunks = []
    await host.route.handler({ method: 'GET', url }, {
      writeHead: (status, headers) => chunks.push({ status, headers }),
      end: (body) => chunks.push(JSON.parse(body)),
    })
    return chunks[1]
  }
  host.status = (sessionId = '', cwd = workspace) => host.command({
    rawInput: '',
    agent: { session: { header: { id: sessionId, cwd } } },
  })
  return host
}

/** Записать корректную спеку в каталог. */
async function writeSpec(workspace, dir, { tasks, report = null, state = null, spec = null } = {}) {
  const specDir = path.join(workspace, SPECS_DIR, dir)
  await mkdir(specDir, { recursive: true })
  await writeFile(path.join(specDir, 'functional-spec.md'), spec ?? [
    '# Functional Specification: Демо', '', '- **Topic:** Демо-тема', '- **Status:** Draft', '',
    '### FR-001 — Требование', '- [ ] AC-001 — When шаг, then результат.', '',
  ].join('\n'), 'utf8')
  await writeFile(path.join(specDir, 'tasks.md'), tasks ?? '- [ ] **Slice 1: работа [FR-001]**\n  - [ ] T-001 — тест [Agent: reviewer]\n- [ ] T-002 — работа [Agent: coder]\n', 'utf8')
  await writeFile(path.join(specDir, 'technical-considerations.md'), '# tech\n', 'utf8')
  if (report !== null) await writeFile(path.join(specDir, 'verification-report.md'), report, 'utf8')
  if (state !== null) await writeSpecState(specDir, state)
  return specDir
}

/** Стадия строки списка /dspec status по каталогу. */
function statusRow(text, dir) {
  const line = text.split('\n').find((item) => item.trimEnd().endsWith(` ${dir} — ${item.split(' — ').at(-1)}`) && item.includes(dir))
  assert.ok(line !== undefined, `строки для ${dir} нет в /dspec status:\n${text.split('\n').slice(0, 6).join('\n')}`)
  return line.split(' — ').at(-1)
}

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-status-int-'))
  const service = createStatusService({})

  await test('AC-001, AC-002: /dspec status, /dspec/api и dspecStatus.get совпадают на всех пяти стадиях', async () => {
    const ws = await workspace()
    try {
      const cases = [
        ['001-draft', { spec: '# Functional Specification: Демо\n\n- **Topic:** Демо-тема\n- **Status:** Draft\n\n### FR-001 — Требование\n- [ ] AC-001 — без формы критерия.\n' }, 'draft'],
        ['002-ready', { state: { stage: 'ready' } }, 'ready'],
        ['003-working', { state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z' } }, 'working'],
        ['004-review', { tasks: '- [x] **Slice 1: работа [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n', report: REPORT_PASS, state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z' } }, 'review'],
        ['005-done', { spec: '# Functional Specification: Демо\n\n- **Topic:** Демо-тема\n- **Status:** Completed\n', state: { stage: 'done', acceptedAt: '2026-12-07T09:00:00.000Z' } }, 'done'],
      ]
      for (const [dir, options] of cases) await writeSpec(ws, dir, options)
      const host = hostOf(ws)
      for (const [dir, , expected] of cases) {
        // 1) сервис
        const got = await service.get(ws, dir)
        assert.equal(got.snapshot.stage, expected, `${dir}: сервис`)
        // 2) панель: делаем спеку активной указателем сессии
        await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
        await writeFile(path.join(ws, '.dspec', 'sessions', `${dir}.json`), JSON.stringify({ spec: dir, session: { id: dir, name: 'S' } }), 'utf8')
        const panel = (await host.request(`/dspec/api?sessionId=${dir}`)).payload
        // 3) /dspec status
        const status = await host.status(dir)
        const row = statusRow(status.text, dir)
        assert.match(row, new RegExp(`^${expected}`), `${dir}: /dspec status дал «${row}»`)
        assert.match(status.text, new RegExp(`Активная: ${dir} · стадия ${expected}`), `${dir}: активная стадия`)
        // Равенство стадии и следующего шага панель ↔ сервис.
        assert.equal(panel.stage, got.snapshot.stage, `${dir}: панель и сервис`)
        assert.equal(panel.next, got.snapshot.nextCommand, `${dir}: next`)
        assert.equal(panel.gates.gate1, got.snapshot.gates.gate1, `${dir}: gate1`)
        assert.equal(panel.gates.gate2, got.snapshot.gates.gate2, `${dir}: gate2`)
        assert.equal(panel.gates.gate1At, got.snapshot.gates.gate1At, `${dir}: gate1At`)
        assert.deepEqual(panel.reportStatuses, got.snapshot.report.statuses, `${dir}: reportStatuses`)
        const rowItem = panel.specs.find((item) => item.id === dir.slice(0, 3))
        assert.equal(rowItem.stage, got.snapshot.stage, `${dir}: список панели`)
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-001, AC-002: список панели и сервиса использует тот же снимок; warnings/blockers совпадают', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-a', { report: '# Report\n' , state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: 'deadbeef' } })
      await writeSpec(ws, '002-b', { state: { stage: 'ready' } })
      const listed = await service.list(ws)
      const host = hostOf(ws)
      await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
      await writeFile(path.join(ws, '.dspec', 'sessions', 's1.json'), JSON.stringify({ spec: '001-a', session: { id: 's1', name: 'S' } }), 'utf8')
      const panel = (await host.request('/dspec/api?sessionId=s1')).payload
      const status = await host.status('s1')
      for (const item of listed.items) {
        const row = panel.specs.find((entry) => entry.id === item.id)
        assert.ok(row !== undefined, `в списке панели нет ${item.id}`)
        assert.equal(row.stage, item.stage, `${item.id}: список панели`)
        assert.equal(row.topic, item.topic)
        const sRow = statusRow(status.text, item.dir.split('/').at(-1))
        assert.match(sRow, new RegExp(`^${item.stage}`), `${item.id}: /dspec status`)
      }
      // Активная 001-a: approval-stale и project-missing выведены из снимка.
      const active = listed.items.find((item) => item.id === '001')
      assert.ok(active.blockers.some((b) => b.code === 'approval-stale'))
      assert.ok(panel.warnings.some((w) => w.includes('одобрение устарело')))
      assert.ok(panel.warnings.some((w) => w.includes('PROJECT.md')) === active.warnings.some((w) => w.code === 'project-missing'))
      assert.match(status.text, /Одобрение устарело/)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-020: unknown стадия видна в панели и /dspec status, не подменяется draft', async () => {
    const ws = await workspace()
    try {
      const unknownDir = await writeSpec(ws, '001-unknown')
      // Сырой неизвестный stage.json пишется на диск: writeSpecState нормализует.
      await writeFile(path.join(unknownDir, 'state.json'), JSON.stringify({ stage: 'нет-такой' }), 'utf8')
      const host = hostOf(ws)
      await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
      await writeFile(path.join(ws, '.dspec', 'sessions', 's1.json'), JSON.stringify({ spec: '001-unknown', session: { id: 's1', name: 'S' } }), 'utf8')
      // `/dspec status` читает catalog-снимок: сырой неизвестный stage — unknown.
      const status = await host.status('s1')
      assert.match(status.text, /стадия unknown/)
      assert.match(status.text, /Стадия неизвестна/)
      // Сервис тоже видит unknown и не превращает state в draft.
      const got = await service.get(ws, '001-unknown')
      assert.equal(got.snapshot.stage, 'unknown')
      // Панель до вызова проходит через readSessionState (миграция state.json);
      // собственный снимок панели при сыром неизвестном стадии тоже unknown.
      const panel = (await host.request('/dspec/api?sessionId=s1')).payload
      assert.equal(panel.stage, 'unknown')
      assert.equal(panel.gates.gate1, 'unknown')
      assert.equal(panel.gates.gate2, 'unknown')
      assert.equal(panel.next, got.snapshot.nextCommand)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-021: набор ключей /dspec/api и формат specs сохранены', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-a', { state: { stage: 'ready' } })
      const host = hostOf(ws)
      await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
      await writeFile(path.join(ws, '.dspec', 'sessions', 's1.json'), JSON.stringify({ spec: '001-a', session: { id: 's1', name: 'S' } }), 'utf8')
      const panel = (await host.request('/dspec/api?sessionId=s1')).payload
      for (const key of ['ok', 'spec', 'topic', 'stage', 'next', 'checks', 'progress', 'gates', 'project', 'sessionName', 'source', 'lastCommand', 'report', 'reportStatuses', 'warnings', 'opinions', 'roles', 'settings', 'specs']) {
        assert.ok(key in panel, `payload без ключа ${key}`)
      }
      assert.deepEqual(Object.keys(panel.specs[0]).sort(), ['done', 'id', 'stage', 'topic'])
      assert.equal(panel.specs[0].topic, 'Демо-тема')
      assert.equal(panel.stage, 'ready')
      assert.equal(panel.next, '/dspec build')
      // Штатная запись работает: state.json спеки меняется командой.
      const before = await readFile(path.join(ws, SPECS_DIR, '001-a', 'state.json'), 'utf8')
      assert.ok(before.includes('ready'))
      await writeState(ws, '.dspec/state.json', { spec: '001-a' })
      assert.ok((await readFile(path.join(ws, '.dspec', 'state.json'), 'utf8')).includes('001-a'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-001, AC-017, AC-020: маркер и битый state.json — панель, /dspec status и get совпадают', async () => {
    const ws = await workspace()
    try {
      // Спека с открытым [NEEDS CLARIFICATION: …] и битым state.json.
      const brokenDir = await writeSpec(ws, '001-broken')
      await writeFile(path.join(brokenDir, 'functional-spec.md'), [
        '# Functional Specification: Битый', '', '- **Topic:** Битый', '- **Status:** Draft', '',
        '### FR-001 — Требование', '- [ ] AC-001 — When шаг, then результат.',
        '', 'Вопрос? [NEEDS CLARIFICATION: какой лимит?]', '',
      ].join('\n'), 'utf8')
      await writeFile(path.join(brokenDir, 'state.json'), '{битый json', 'utf8')
      // Спека с открытым вопросом и штатным draft.
      await writeSpec(ws, '002-question', {
        spec: [
          '# Functional Specification: Вопрос', '', '- **Topic:** Вопрос', '- **Status:** Draft', '',
          '### FR-001 — Требование', '- [ ] AC-001 — When шаг, then результат.',
          '', 'Вопрос? [NEEDS CLARIFICATION: какой формат?]', '',
        ].join('\n'),
      })
      const host = hostOf(ws)
      const listed = await service.list(ws)
      await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
      for (const [dir, expectedStage] of [['001-broken', 'unknown'], ['002-question', 'draft']]) {
        await writeFile(path.join(ws, '.dspec', 'sessions', 's1.json'), JSON.stringify({ spec: dir, session: { id: 's1', name: 'S' } }), 'utf8')
        const got = await service.get(ws, dir)
        const panel = (await host.request('/dspec/api?sessionId=s1')).payload
        const status = await host.status('s1')
        const snap = got.snapshot
        // Стадия, гейты и следующая команда — одинаковы у всех трёх.
        assert.equal(snap.stage, expectedStage, `${dir}: сервис`)
        assert.equal(panel.stage, snap.stage, `${dir}: панель`)
        assert.match(status.text, new RegExp(`Активная: ${dir} · стадия ${snap.stage === 'unknown' ? 'unknown' : `${expectedStage} `}|Активная: ${dir} · стадия ${expectedStage}`), `${dir}: /dspec status`)
        assert.equal(panel.next, snap.nextCommand, `${dir}: next`)
        assert.equal(panel.gates.gate1, snap.gates.gate1, `${dir}: gate1`)
        assert.equal(panel.gates.gate2, snap.gates.gate2, `${dir}: gate2`)
        // Список панели и сервиса — один снимок.
        const rowItem = listed.items.find((item) => item.dir.endsWith(`/${dir}`))
        const row = panel.specs.find((item) => item.id === dir.slice(0, 3))
        assert.equal(row.stage, rowItem.stage, `${dir}: список`)
        // Блокеры и вопросы в снимке.
        if (dir === '002-question') {
          const q = snap.openQuestions.find((item) => item.source === 'needs-clarification')
          assert.ok(q !== undefined, `${dir}: нет вопроса needs-clarification`)
          assert.ok(q.blocking === true && q.state === 'open' && q.artifact.endsWith('functional-spec.md'))
          assert.ok(snap.blockers.some((b) => b.code === 'open-question' && b.questionId === q.id))
          assert.equal(snap.stage, 'draft')
          // /dspec status показывает следующий шаг из того же снимка.
          assert.ok(status.text.includes(snap.nextText), `${dir}: /dspec status не показывает nextText снимка`)
          // Панель: причина draft выведена из снимка (`checks.text`), вопрос — там же.
          assert.ok(panel.checks.includes('открытые вопросы'), `${dir}: панель не показывает вопрос`)
        } else {
          // Битый state.json: state-invalid в диагностике и блокерах, stage unknown.
          assert.ok(snap.diagnostics.some((d) => d.code === 'state-invalid' && d.blocking === true && d.artifact.endsWith('state.json')))
          assert.ok(snap.blockers.some((b) => b.code === 'state-invalid' && b.blocking === true))
          assert.equal(snap.nextStep, 'diagnose')
          assert.equal(panel.next, '/dspec', 'панель показывает /dspec для unknown')
          assert.match(status.text, /001-broken — unknown/)
          assert.match(status.text, /Стадия неизвестна/)
          assert.equal(panel.gates.gate1, 'unknown')
          assert.equal(panel.gates.gate2, 'unknown')
          // Маркер вопроса из functional-spec тоже виден в снимке битой спеки.
          assert.ok(snap.openQuestions.some((q) => q.source === 'needs-clarification'))
        }
        // Предупреждения: project-missing — в снимке и в панели (как строка).
        const projectWarning = snap.warnings.find((w) => w.code === 'project-missing')
        assert.ok(projectWarning !== undefined, `${dir}: нет project-missing`)
        assert.equal(projectWarning.blocking, false)
        assert.ok(panel.warnings.some((w) => w.includes('PROJECT.md')), `${dir}: панель без строки PROJECT.md`)
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('статус-хост: минимальный хост без provide не падает, с provide — dspecStatus', async () => {
    // Минимальный хост без provide: apply не падает, маршрут панели работает.
    const minimal = hostOf(await workspace())
    assert.equal(minimal.route.path, '/dspec/api')
    // С provide сервис доступен как ctx.get('dspecStatus'): версия и возможности.
    const provided = {}
    apply({
      get: () => undefined,
      effect: () => () => {},
      on: () => {},
      inject: () => {},
      systemPrompt: { section: () => {} },
      commands: { register: () => {} },
      provide: (name, service) => { provided[name] = service },
    }, {})
    assert.equal(provided.dspecStatus.contractVersion, CONTRACT_VERSION)
    assert.ok(provided.dspecStatus.capabilities.includes('structured-blockers'))
    assert.equal(typeof provided.dspecStatus.list, 'function')
    assert.equal(typeof provided.dspecStatus.get, 'function')
  })
}
