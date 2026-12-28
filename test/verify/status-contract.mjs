/**
 * Контракт `dspecStatus`: пять стадий и гейты, обязательные поля снимка,
 * свежесть отчёта, структурированные блокировки, предупреждения, открытые
 * вопросы, legacy-алиасы стадий и `unknown`/битое/противоречивое состояние.
 * Вычислитель, reader и сервис — только чтение: здесь проверяются данные.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { createStatusService } from '../../lib/status-service.js'
import {
  BLOCKER_CODES, CONTRACT_VERSION, SNAPSHOT_STAGES, WARNING_CODES,
} from '../../lib/status-contract.js'
import {
  REPORT_FAIL, REPORT_PASS, SPECS_DIR, TASKS_DRAFT, assertShape, draftSpec, specText, tasksText, writeSpec,
} from './status-fixtures.mjs'

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-status-'))
  const service = createStatusService({})

  await test('AC-003, AC-012, AC-019: пять стадий, гейты и следующий шаг без угадывания', async () => {
    const ws = await workspace()
    try {
      const cases = [
        ['001-draft', { spec: draftSpec() }, { nextStep: 'spec', nextCommand: '/dspec plan', gate1: 'pending', gate2: 'pending' }],
        ['002-ready', { state: { stage: 'ready' } }, { nextStep: 'gate1', nextCommand: '/dspec build', gate1: 'pending', gate2: 'pending' }],
        ['003-working', { state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z' } }, { nextStep: 'implement', nextCommand: '/dspec build', gate1: 'approved', gate2: 'pending' }],
        ['004-review', { tasks: tasksText(true), report: REPORT_PASS, state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z' } }, { nextStep: 'gate2', nextCommand: '/dspec accept', gate1: 'approved', gate2: 'ready' }],
        ['005-done', { spec: specText({ status: 'Completed' }), state: { stage: 'done', acceptedAt: '2026-12-07T09:00:00.000Z' } }, { nextStep: 'done', nextCommand: '/dspec <замечание>', gate1: 'approved', gate2: 'ready' }],
      ]
      const stages = ['draft', 'ready', 'working', 'review', 'done']
      for (const [index, [dir, options, expected]] of cases.entries()) {
        await writeSpec(ws, dir, options)
        const snapshot = (await service.get(ws, dir)).snapshot
        assert.ok(snapshot !== null, `${dir}: снимок не найден`)
        assertShape(snapshot)
        assert.equal(snapshot.stage, stages[index], dir)
        assert.equal(snapshot.nextStep, expected.nextStep)
        assert.equal(snapshot.nextCommand, expected.nextCommand)
        assert.equal(snapshot.gates.gate1, expected.gate1)
        assert.equal(snapshot.gates.gate2, expected.gate2)
        for (const key of ['gate1At', 'reportFresh', 'reportStaleReason']) {
          assert.ok(key in snapshot.gates, `gates.${key}`)
        }
        assert.ok(snapshot.dir.startsWith(`${SPECS_DIR}/`), snapshot.dir)
        assert.notEqual(snapshot.id, '')
        assert.notEqual(snapshot.slug, '')
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-013: свежесть отчёта, FAIL/NOT TESTED и блокировка Г2 на review', async () => {
    const ws = await workspace()
    try {
      // Свежий отчёт: fresh, parsed FAIL/NOT TESTED, отдельные блокеры и Г2 pending.
      const fresh = await writeSpec(ws, '001-review', {
        tasks: tasksText(true),
        report: REPORT_FAIL,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const snap = (await service.get(ws, '001-review')).snapshot
      assert.equal(snap.stage, 'review')
      assert.equal(snap.report.fresh, true)
      assert.equal(snap.report.exists, true)
      assert.equal(snap.gates.reportFresh, true)
      assert.equal(snap.gates.reportStaleReason, null)
      assert.deepEqual(snap.report.statuses.fail, ['AC-001'])
      assert.deepEqual(snap.report.statuses.notTested, ['AC-002'])
      assert.equal(snap.gates.gate2, 'pending', 'FAIL/NOT TESTED держит Г2')
      assert.equal(snap.nextStep, 'fix')
      assert.equal(snap.nextCommand, '/dspec <замечание>')
      const fail = snap.blockers.find((b) => b.code === 'report-fail')
      const notTested = snap.blockers.find((b) => b.code === 'report-not-tested')
      assert.ok(fail && notTested, 'отдельные блокеры report-fail и report-not-tested')
      for (const issue of [fail, notTested]) {
        assert.equal(issue.category, 'report')
        assert.equal(issue.severity, 'error')
        assert.equal(issue.blocking, true)
      }
      assert.equal(fail.ac, 'AC-001')
      assert.equal(notTested.ac, 'AC-002')
      assert.ok(fail.artifact.endsWith('verification-report.md'))

      // Отсутствующий отчёт на review: fresh false, missing, Г2 pending, report-missing.
      await rm(path.join(fresh, 'verification-report.md'))
      const missing = (await service.get(ws, '001-review')).snapshot
      assert.equal(missing.report.fresh, false)
      assert.equal(missing.report.staleReason, 'missing')
      assert.equal(missing.gates.reportFresh, false)
      assert.equal(missing.gates.reportStaleReason, 'missing')
      assert.equal(missing.gates.gate2, 'pending')
      assert.ok(missing.blockers.some((b) => b.code === 'report-missing' && b.blocking === true))

      // Отчёт помечен устаревшим (reportStaleAt новее файла): stale.
      await writeFile(path.join(fresh, 'verification-report.md'), REPORT_PASS, 'utf8')
      const staleDir = await writeSpec(ws, '002-stale', {
        tasks: tasksText(true),
        report: REPORT_PASS,
        reportAge: 60_000,
        state: { stage: 'review', reportStaleAt: new Date().toISOString() },
      })
      assert.ok(staleDir)
      const stale = (await service.get(ws, '002-stale')).snapshot
      assert.equal(stale.report.fresh, false)
      assert.equal(stale.report.staleReason, 'stale')
      assert.equal(stale.gates.reportFresh, false)
      assert.equal(stale.gates.reportStaleReason, 'stale')
      assert.equal(stale.gates.gate2, 'pending')
      assert.ok(stale.blockers.some((b) => b.code === 'report-stale' && b.blocking === true))

      // Нечитаемый отчёт: на месте файла каталог — stat/read дают unreadable.
      const unreadableDir = await writeSpec(ws, '003-unreadable', {
        tasks: tasksText(true),
        report: null,
        state: { stage: 'review', reportStaleAt: new Date(Date.now() - 1000).toISOString() },
      })
      await mkdir(path.join(unreadableDir, 'verification-report.md'), { recursive: true })
      const unreadable = (await service.get(ws, '003-unreadable')).snapshot
      assert.equal(unreadable.report.fresh, false)
      assert.equal(unreadable.report.staleReason, 'unreadable')
      assert.equal(unreadable.gates.reportFresh, false)
      assert.equal(unreadable.gates.reportStaleReason, 'unreadable')
      assert.equal(unreadable.gates.gate2, 'pending')
      assert.ok(unreadable.blockers.some((b) => b.code === 'report-unreadable' && b.blocking === true))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-014, AC-015: механические проверки, нехватка плана и структура Issue', async () => {
    const ws = await workspace()
    try {
      // Неполный план: нет технического решения и tasks.md, спека без FR.
      await writeSpec(ws, '001-broken', { spec: '# Функциональная спека\n', tasks: null, tech: false })
      const broken = (await service.get(ws, '001-broken')).snapshot
      assertShape(broken)
      assert.match(broken.checks.text, /план неполный|функциональную спеку|нет/)
      assert.equal(broken.checks.specOk, false)
      assert.ok(broken.blockers.some((b) => b.code === 'plan-missing' && b.category === 'plan' && b.blocking === true && b.artifact !== null))
      assert.ok(broken.blockers.some((b) => b.code === 'check-spec' && b.category === 'check' && b.blocking === true && b.artifact.endsWith('functional-spec.md')))
      assert.equal(broken.nextStep, 'spec')
      assert.equal(broken.nextCommand, '/dspec plan')
      // Словарь кодов покрывает минимум из контракта.
      for (const code of ['open-question', 'gate-pending', 'plan-missing', 'check-spec', 'check-tasks', 'check-report', 'check-coverage', 'report-missing', 'report-stale', 'report-fail', 'report-not-tested', 'approval-stale', 'state-unknown', 'state-invalid', 'state-contradictory', 'lookup-not-found', 'lookup-ambiguous']) {
        assert.ok(BLOCKER_CODES.includes(code), `BLOCKER_CODES: нет ${code}`)
      }
      for (const code of ['project-missing', 'project-over', 'project-stale', 'project-behind', 'project-unreadable', 'legacy-done-mismatch', 'legacy-accepted-by-artifact']) {
        assert.ok(WARNING_CODES.includes(code), `WARNING_CODES: нет ${code}`)
      }
      // Неудачная проверка tasks.md: слайс без тест-задачи.
      await writeSpec(ws, '002-tasks', { tasks: '- [ ] **Slice 1: работа [FR-001]**\n  - [ ] T-001 — работа [Agent: coder]\n', state: { stage: 'ready' } })
      const tasksBad = (await service.get(ws, '002-tasks')).snapshot
      assert.ok(tasksBad.blockers.some((b) => b.code === 'check-tasks' && b.category === 'check' && b.blocking === true))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-016: устаревшее одобрение — approval-stale, предупреждения — Issue с blocking false', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-working', { state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: 'deadbeef' } })
      const snap = (await service.get(ws, '001-working')).snapshot
      assert.ok(snap.blockers.some((b) => b.code === 'approval-stale' && b.category === 'approval' && b.blocking === true))
      // Нет PROJECT.md — предупреждение project-missing той же формы.
      const projectWarning = snap.warnings.find((w) => w.code === 'project-missing')
      assert.ok(projectWarning, 'warnings должны содержать project-missing')
      assert.equal(projectWarning.blocking, false)
      assert.equal(projectWarning.category, 'project')
      assert.equal(projectWarning.severity, 'warning')
      for (const field of ['code', 'category', 'severity', 'blocking', 'message', 'questionId', 'artifact', 'line', 'ac']) {
        assert.ok(field in projectWarning, `warning без поля ${field}`)
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-017, AC-018: маркеры и вопросы гейтов', async () => {
    const ws = await workspace()
    try {
      const marker = 'Вопрос ко мне: [NEEDS CLARIFICATION: какой формат по умолчанию]'
      await writeSpec(ws, '001-questions', { spec: specText({ extra: marker }), tech: false, tasks: null })
      const first = (await service.get(ws, '001-questions')).snapshot
      const second = (await service.get(ws, '001-questions')).snapshot
      assert.equal(first.stage, 'draft')
      const q = first.openQuestions.find((item) => item.source === 'needs-clarification')
      assert.ok(q, 'маркер должен дать вопрос')
      assert.equal(q.blocking, true)
      assert.equal(q.state, 'open')
      assert.equal(q.text, 'какой формат по умолчанию')
      assert.ok(q.artifact.endsWith('functional-spec.md'))
      assert.equal(typeof q.line, 'number')
      assert.equal(q.id, second.openQuestions.find((item) => item.source === 'needs-clarification').id, 'id вопроса детерминирован')
      assert.ok(first.blockers.some((b) => b.code === 'open-question' && b.questionId === q.id && b.blocking === true))

      // Гейт Г1: вопрос gate:gate1 со ссылкой из блокера gate-pending.
      await writeSpec(ws, '002-gate1', { tasks: tasksText() })
      const ready = (await service.get(ws, '002-gate1')).snapshot
      assert.equal(ready.stage, 'ready')
      const g1 = ready.openQuestions.find((item) => item.id === 'gate:gate1')
      assert.ok(g1, 'на ready есть вопрос gate:gate1')
      assert.equal(g1.source, 'gate')
      assert.equal(g1.blocking, true)
      assert.ok(ready.blockers.some((b) => b.code === 'gate-pending' && b.questionId === 'gate:gate1' && b.blocking === true))

      // Гейт Г2: вопрос gate:gate2 на review со свежим отчётом.
      await writeSpec(ws, '003-gate2', {
        tasks: tasksText(true),
        report: REPORT_PASS,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const review = (await service.get(ws, '003-gate2')).snapshot
      const g2 = review.openQuestions.find((item) => item.id === 'gate:gate2')
      assert.ok(g2, 'на review есть вопрос gate:gate2')
      assert.equal(g2.source, 'gate')
      assert.equal(g2.blocking, true)
      assert.ok(review.blockers.some((b) => b.code === 'gate-pending' && b.questionId === 'gate:gate2'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-020: unknown stage, битый state и противоречие — blocking-диагностика', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-unknown', { state: { stage: 'нет-такой' } })
      await writeSpec(ws, '002-invalid', { state: '{битый json' })
      await writeSpec(ws, '003-contradict', { state: { stage: 'working', acceptedAt: '2026-12-07T09:00:00.000Z' } })
      for (const [dir, code] of [['001-unknown', 'state-unknown'], ['002-invalid', 'state-invalid'], ['003-contradict', 'state-contradictory']]) {
        const snap = (await service.get(ws, dir)).snapshot
        assertShape(snap)
        assert.equal(snap.stage, 'unknown', dir)
        assert.equal(snap.gates.gate1, 'unknown', `${dir}: gate1 unknown`)
        assert.equal(snap.gates.gate2, 'unknown', `${dir}: gate2 unknown`)
        assert.equal(snap.nextStep, 'diagnose')
        assert.equal(snap.nextCommand, '/dspec')
        const diag = snap.diagnostics.find((d) => d.code === code)
        assert.ok(diag, `${dir}: нет диагностики ${code}`)
        assert.equal(diag.blocking, true)
        assert.ok(diag.artifact.endsWith('state.json'))
        assert.ok(snap.blockers.some((b) => b.code === code && b.blocking === true), `${dir}: ${code} не дублирован в blockers`)
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-003: legacy-алиасы стадий нормализуются; SNAPSHOT_STAGES включает unknown', async () => {
    assert.deepEqual([...SNAPSHOT_STAGES], ['draft', 'ready', 'working', 'review', 'done', 'unknown'])
    const ws = await workspace()
    try {
      const cases = [
        ['001-planned', 'planned', 'draft'],
        ['002-sliced', 'sliced', 'ready'],
        ['003-reopened', 'reopened', 'ready'],
        ['004-approved', 'approved', 'working'],
        ['005-implemented', 'implemented', 'working'],
        ['006-verified', 'verified', 'review'],
        ['007-completed', 'completed', 'done'],
      ]
      // Задачи закрыты — только у legacy-стадий done/review: у остальных алиасов
      // явная стадия review при открытых задачах по техрешению — противоречие.
      const closedTasks = '- [x] **Slice 1: работа [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n'
      for (const [dir, legacy, expected] of cases) {
        const done = legacy === 'verified' || legacy === 'completed'
        await writeSpec(ws, dir, {
          state: { stage: legacy },
          spec: legacy === 'planned' ? draftSpec() : specText(),
          tasks: done ? closedTasks : TASKS_DRAFT,
        })
        const snap = (await service.get(ws, dir)).snapshot
        assert.equal(snap.stage, expected, `${legacy} → ${expected}`)
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-020, §2: review с открытыми задачами — state-contradictory и unknown', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-contradict', { state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' } })
      const got = await service.get(ws, '001-contradict')
      const snap = got.snapshot
      assertShape(snap)
      assert.equal(snap.stage, 'unknown')
      assert.equal(snap.gates.gate1, 'unknown')
      assert.equal(snap.gates.gate2, 'unknown')
      assert.equal(snap.nextStep, 'diagnose')
      assert.equal(snap.nextCommand, '/dspec')
      assert.ok(snap.diagnostics.some((d) => d.code === 'state-contradictory' && d.blocking === true && d.artifact.endsWith('state.json')))
      assert.ok(snap.blockers.some((b) => b.code === 'state-contradictory' && b.blocking === true))
      assert.ok(got.diagnostics.some((d) => d.code === 'state-contradictory'))
      // Контроль: quick без задач — не противоречие; закрытые задачи — штатный
      // review, даже со свежим FAIL-отчётом (тогда Г2 pending).
      await writeSpec(ws, '002-quick-review', {
        spec: specText().replace('- **Status:** Draft', '- **Status:** Draft\n- **Mode:** quick'), tasks: null, tech: false,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      assert.notEqual((await service.get(ws, '002-quick-review')).snapshot.stage, 'unknown')
      const closedTasks = '- [x] **Slice 1: работа [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n'
      await writeSpec(ws, '003-closed-review', { tasks: closedTasks, report: REPORT_PASS, state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' } })
      assert.equal((await service.get(ws, '003-closed-review')).snapshot.stage, 'review')
      await writeSpec(ws, '004-fail-review', { tasks: closedTasks, report: REPORT_FAIL, state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' } })
      const fail = (await service.get(ws, '004-fail-review')).snapshot
      assert.equal(fail.stage, 'review')
      assert.equal(fail.gates.gate2, 'pending')
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-020, AC-016: legacy-алиасы дают approval-stale согласованно с approvalIsStale', async () => {
    const ws = await workspace()
    try {
      const { approvalIsStale } = await import('../../lib/approval.js')
      for (const legacy of ['approved', 'implemented', 'verified', 'completed']) {
        const done = legacy === 'verified' || legacy === 'completed'
        await writeSpec(ws, `001-${legacy}`, {
          state: { stage: legacy, approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: 'deadbeef' },
          tasks: done ? tasksText(true) : TASKS_DRAFT,
          report: done ? REPORT_PASS : null,
        })
        const snap = (await service.get(ws, `001-${legacy}`)).snapshot
        assert.notEqual(snap.stage, 'unknown', `${legacy}: алиас не должен стать unknown`)
        assert.ok(snap.blockers.some((b) => b.code === 'approval-stale' && b.blocking === true), `${legacy}: нет approval-stale`)
        const stale = await approvalIsStale(path.join(ws, SPECS_DIR, `001-${legacy}`), { stage: legacy })
        assert.equal(snap.blockers.some((b) => b.code === 'approval-stale'), stale, `${legacy}: расхождение с approvalIsStale`)
      }
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-020, §2: legacy-состояние без state.json читается из сессии в памяти, без записи', async () => {
    const ws = await workspace()
    try {
      // Все задачи закрыты: иначе явная working-стадия дала бы штатный review.
      await writeSpec(ws, '001-legacy', { state: null, tasks: '- [x] **Slice 1: работа [FR-001]**\n  - [x] T-001 — тест [Agent: reviewer]\n' })
      await mkdir(path.join(ws, '.dspec', 'sessions'), { recursive: true })
      await writeFile(path.join(ws, '.dspec', 'sessions', 's1.json'), JSON.stringify({ spec: '001-legacy', stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: 'deadbeef' }), 'utf8')
      const snap = (await service.get(ws, '001-legacy')).snapshot
      assert.equal(snap.stage, 'working', 'legacy-стадия из сессии должна быть видна')
      assert.ok(snap.blockers.some((b) => b.code === 'approval-stale'), 'одобрение из legacy-сессии устаревает')
      // Записи миграции на диск нет: state.json в каталоге спеки не появился.
      await assert.rejects(readFile(path.join(ws, SPECS_DIR, '001-legacy', 'state.json'), 'utf8'))
      // То же через общий .dspec/state.json без своей сессии.
      await writeSpec(ws, '002-shared', { state: null })
      await rm(path.join(ws, '.dspec', 'sessions'), { recursive: true, force: true })
      await writeFile(path.join(ws, '.dspec', 'state.json'), JSON.stringify({ spec: '002-shared', stage: 'done', acceptedAt: '2026-12-07T09:00:00.000Z' }), 'utf8')
      assert.equal((await service.get(ws, '002-shared')).snapshot.stage, 'done')
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('AC-007, AC-012, AC-022: у снимка нет лишних полей, обязательные — всегда на месте', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-minimal', { spec: null, tasks: null, tech: false })
      const snap = (await service.get(ws, '001-minimal')).snapshot
      assertShape(snap)
      assert.deepEqual(Object.keys(snap).sort(), [
        'blockers', 'capabilities', 'checks', 'contractVersion', 'diagnostics', 'dir', 'gates',
        'id', 'nextCommand', 'nextStep', 'nextText', 'openQuestions', 'progress', 'report',
        'slug', 'stage', 'topic', 'warnings',
      ])
      // Обязательные поля пустого снимка: null/false/[] вместо отсутствия.
      assert.equal(snap.report.path, null)
      assert.equal(snap.report.exists, false)
      assert.equal(snap.report.fresh, false)
      assert.equal(snap.report.staleReason, 'missing')
      assert.deepEqual(snap.report.statuses, { fail: [], notTested: [] })
      assert.equal(snap.gates.gate1At, '')
      assert.deepEqual(snap.openQuestions, [])
      // Имена, поля конкретных сторонних плагинов в сервисных модулях и документе.
      const forbidden = ['chatgpt', 'claude', 'openai', 'gemini', 'litellm', 'copilot', 'externalPlugin']
      for (const file of ['status-contract.js', 'spec-snapshot.js', 'status-reader.js', 'status-service.js']) {
        const source = await readFile(new URL(`../../lib/${file}`, import.meta.url), 'utf8')
        for (const name of forbidden) assert.equal(source.toLowerCase().includes(name.toLowerCase()), false, `${file}: упоминание ${name}`)
      }
      const doc = await readFile(new URL('../../docs/status-contract.md', import.meta.url), 'utf8')
      for (const name of forbidden) assert.equal(doc.toLowerCase().includes(name.toLowerCase()), false, `docs/status-contract.md: упоминание ${name}`)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
