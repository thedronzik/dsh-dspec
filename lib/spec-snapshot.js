/**
 * Чистый вычислитель снимка одной спеки: из уже прочитанных фактов собирает
 * SpecStatusSnapshot по контракту `status-contract.js`. Без fs, сети и записи:
 * одинаковый вход — одинаковый результат, undefined значением не выводится.
 *
 * Правила стадий, гейтов, отчёта и следующего шага не повторяются здесь, а
 * берутся из общих функций `state.js`, `router.js`, `status-ui.js` и
 * `stage-message.js`; модуль лишь раскладывает их в структурированные поля.
 */

import { createHash } from 'node:crypto'

import {
  allTasksDone,
  draftReasonsFromFiles,
  missingPlanArtifacts,
  normalizeStage,
  normalizeState,
  STAGE_MIGRATION,
  STAGES,
  stageFromFiles,
} from './state.js'
import { commandForStep } from './router.js'
import { nextStepFor } from './stage-message.js'
import { progress } from './progress.js'
import { gatesFor } from './status-ui.js'
import { contractMeta, makeIssue, normalizeIssue, normalizeQuestion } from './status-contract.js'
import { planSizeOf } from './plan-budget.js'

/** Стадия вне пяти и вне таблицы legacy: «не задана» — валидный draft. */
function stageKnown(raw) {
  return raw === '' || STAGES.includes(raw) || Object.hasOwn(STAGE_MIGRATION, raw)
}

/** Структурная форма Issue для предупреждений; блокировка сохраняется как false. */
function asWarning(item, code) {
  const issue = normalizeIssue(item)
  return { ...issue, code: issue.code || code, blocking: false }
}

/** Стабильный хеш вопроса: источник, артефакт, строка и нормализованный текст. */
export function questionIdOf(source, artifact, line, text) {
  const normalized = String(text ?? '').trim().replace(/\s+/gu, ' ').toLowerCase()
  const digest = createHash('sha256').update(`${source}|${artifact}|${line ?? 0}|${normalized}`).digest('hex')
  return `q:${digest.slice(0, 16)}`
}

/** Прогресс из текста tasks.md; пустой файл — нули. */
function progressOf(tasksText) {
  const info = progress(String(tasksText ?? ''))
  return {
    slicesDone: info.slicesDone,
    slicesTotal: info.slicesTotal,
    tasksDone: info.tasksDone,
    tasksTotal: info.tasksTotal,
    currentTask: info.currentTask === null ? '' : String(info.currentTask),
  }
}

/** Отчёт: путь, наличие, свежесть и распарсенные открытые AC. */
function reportFact(facts, specRel) {
  const fact = facts.report ?? {}
  const exists = fact.exists === true
  const fresh = fact.fresh === true
  const staleReason = fresh ? null : (fact.staleReason ?? 'missing')
  const statuses = fact.statuses ?? { fail: [], notTested: [] }
  return {
    path: exists ? `${specRel}/verification-report.md` : null,
    exists,
    fresh,
    staleReason,
    staleAt: typeof fact.staleAt === 'string' && fact.staleAt !== '' ? fact.staleAt : null,
    statuses: { fail: [...(statuses.fail ?? [])], notTested: [...(statuses.notTested ?? [])] },
  }
}

/** Сводка механических проверок: общий `ok`, флаги по артефактам и текст. */
function checksFact(files, draftReasons) {
  const specOk = files.specOk === true
  const tasksOk = files.tasksOk === true
  const reportOk = files.reportOk !== false
  const coverageOk = files.coverageOk !== false
  return {
    ok: specOk && tasksOk && reportOk && coverageOk,
    specOk,
    tasksOk,
    reportOk,
    coverageOk,
    text: typeof files.checksText === 'string' ? files.checksText : draftReasons.slice(0, 2).join('; '),
  }
}

/**
 * Сборка снимка одной спеки.
 *
 * @param {object} input — факты read-only чтения (lib/status-reader.js):
 *   `{ workspaceRel, specRel, id, slug, topic, state (сырой state.json или null),
 *   stateProblem: 'invalid'|'contradictory'|null, files (результат specFiles),
 *   filesRead (hasSpec/hasTasks/hasTech/hasReport/quick/...), reportText,
 *   report (exists/fresh/staleReason/statuses), staleAt, approvalStale,
 *   projectLevel, specStatus, extraDiagnostics }`.
 * @returns {object} SpecStatusSnapshot с обязательными полями.
 */
export function buildSnapshot(input) {
  const facts = input !== null && typeof input === 'object' ? input : {}
  const specRel = String(facts.specRel ?? '')
  const workspaceRel = String(facts.workspaceRel ?? specRel)
  const id = String(facts.id ?? '')
  const slug = String(facts.slug ?? '')
  const topic = String(facts.topic ?? '')
  const stateFile = `${specRel}/state.json`
  const raw = facts.state
  const rawState = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const state = normalizeState(rawState)
  const files = facts.files ?? {}
  const report = reportFact(facts, specRel)
  const diagnostics = []
  let stateProblem = facts.stateProblem ?? null
  // Противоречие стадии review и незакрытых задач: явная review у не-quick
  // спеки, но allTasksDone(files.tasksText) — false. Свежий отчёт с открытыми
  // AC при закрытых задачах — штатный review с блокерами Г2, не противоречие.
  const rawStageName = String(rawState.stage ?? '').trim()
  const reviewContradiction = normalizeStage(rawStageName) === 'review' && files.quick !== true
    && !allTasksDone(String(facts.tasksText ?? ''))
  if (stateProblem === null) {
    if (id === '' || slug === '') stateProblem = 'invalid'
    else if (!stageKnown(rawStageName)) stateProblem = 'unknown'
    else if (typeof rawState.acceptedAt === 'string' && rawState.acceptedAt.trim() !== '' && normalizeStage(rawState.stage) !== 'done') stateProblem = 'contradictory'
    else if (reviewContradiction) stateProblem = 'contradictory'
  }
  const stateCode = { invalid: 'state-invalid', unknown: 'state-unknown', contradictory: 'state-contradictory' }[stateProblem]
  if (stateProblem !== null) {
    const message = stateProblem === 'invalid'
      ? 'state.json не читается, не является JSON-объектом или не содержит id/slug'
      : (stateProblem === 'unknown'
        ? `неизвестная стадия: ${rawStageName || '(пусто)'}`
        : (reviewContradiction
          ? 'state.json противоречит признакам спеки: стадия review при незакрытых задачах'
          : 'state.json противоречит признакам спеки: acceptedAt записан при стадии не done'))
    diagnostics.push(makeIssue(stateCode, message, { category: 'state', blocking: true, artifact: stateFile }))
  }
  for (const extra of Array.isArray(facts.extraDiagnostics) ? facts.extraDiagnostics : []) diagnostics.push(normalizeIssue(extra))

  const draftReasons = draftReasonsFromFiles(files)
  const checks = checksFact(files, draftReasons)
  const knownStage = stateProblem === null
  let stage = knownStage ? stageFromFiles({
    state,
    quick: files.quick === true,
    hasTasks: files.hasTasks === true,
    hasTech: files.hasTech === true,
    hasReport: files.hasReport === true,
    tasksText: String(facts.tasksText ?? ''),
    reportFresh: report.fresh,
    specStatus: String(files.specStatus ?? ''),
    specOk: files.specOk === true,
    tasksOk: files.tasksOk === true,
    hasOpenQuestions: files.hasOpenQuestions === true,
  }) : 'unknown'
  const isReview = stage === 'review'
  const openAcs = report.statuses.fail.length > 0 || report.statuses.notTested.length > 0
  // Г2 не готов, когда отчёт на review отсутствует/устарел/нечитаем или в
  // свежем отчёте не-done спеки есть FAIL/NOT TESTED (AC-013, AC-015).
  const blocksGate2 = stage !== 'done' && (openAcs || !report.fresh)
  const warnings = []
  const blockers = []
  const questions = []

  // Гейты для валидной стадии — общий gatesFor; на review с открытыми AC или
  // несвежим отчётом Г2 не готов (AC-013, AC-015). Для unknown — явный unknown.
  const gatesBase = knownStage
    ? gatesFor({ stage, state, hasFreshReport: report.fresh })
    : { gate1: 'pending', gate1At: '', gate2: 'pending' }
  const gates = {
    gate1: knownStage ? gatesBase.gate1 : 'unknown',
    gate1At: knownStage ? gatesBase.gate1At : '',
    gate2: knownStage ? (blocksGate2 ? 'pending' : gatesBase.gate2) : 'unknown',
    reportFresh: report.fresh,
    reportStaleReason: report.staleReason,
  }

  // Вопросы: только настоящие маркеры `[NEEDS CLARIFICATION: …]`. Штатные
  // гейты Γ1/Γ2 — не вопросы, а структурированные поля gates.g1/g2.
  for (const marker of Array.isArray(files.questions) ? files.questions : []) {
    const artifact = `${specRel}/functional-spec.md`
    const qid = questionIdOf('needs-clarification', artifact, marker.line, marker.text)
    questions.push(normalizeQuestion({
      id: qid,
      text: marker.text,
      source: 'needs-clarification',
      blocking: true,
      state: 'open',
      artifact,
      line: marker.line,
    }))
    blockers.push(makeIssue('open-question', `открытый вопрос к пользователю: ${marker.text || 'без текста'}`, {
      category: 'question', blocking: true, questionId: qid, artifact, line: marker.line,
    }))
  }
  // Механические проверки и нехватка плана.
  if (stateProblem !== null) {
    for (const item of diagnostics) blockers.push({ ...item })
  } else {
    if (files.hasSpec === false) blockers.push(makeIssue('plan-missing', 'нет файла functional-spec.md', { category: 'plan', blocking: true, artifact: `${specRel}/functional-spec.md` }))
    for (const file of missingPlanArtifacts({ quick: files.quick === true, hasTasks: files.hasTasks === true, hasTech: files.hasTech === true })) {
      blockers.push(makeIssue('plan-missing', `нет файла ${file}`, { category: 'plan', blocking: true, artifact: `${specRel}/${file}` }))
    }
    if (files.hasSpec === true && files.specOk === false) {
      for (const problem of Array.isArray(files.specProblems) ? files.specProblems : []) {
        blockers.push(makeIssue('check-spec', String(problem), { category: 'check', blocking: true, artifact: `${specRel}/functional-spec.md` }))
      }
    }
    if (files.hasTasks === true && files.tasksOk === false) {
      for (const problem of Array.isArray(files.tasksProblems) ? files.tasksProblems : []) {
        blockers.push(makeIssue('check-tasks', String(problem), { category: 'check', blocking: true, artifact: `${specRel}/tasks.md` }))
      }
    }
    if (files.hasReport === true) {
      for (const problem of Array.isArray(files.reportProblems) ? files.reportProblems : []) {
        blockers.push(makeIssue('check-report', String(problem), { category: 'check', blocking: true, artifact: `${specRel}/verification-report.md` }))
      }
      for (const problem of Array.isArray(files.coverageProblems) ? files.coverageProblems : []) {
        blockers.push(makeIssue('check-coverage', String(problem), { category: 'check', blocking: true, artifact: `${specRel}/verification-report.md` }))
      }
    }
  }

  // Отчёт: на review и done обязателен свежий; нет файла — report-missing,
  // старше отметки — report-stale, не читается — report-unreadable (AC-013).
  const reportRel = `${specRel}/verification-report.md`
  if (stage === 'review' || stage === 'done') {
    if (!report.exists) {
      blockers.push(makeIssue('report-missing', 'нет verification-report.md', { category: 'report', blocking: true, artifact: reportRel }))
    } else if (!report.fresh && report.staleReason === 'stale') {
      blockers.push(makeIssue('report-stale', 'отчёт устарел: артефакты менялись после его записи', { category: 'report', blocking: true, artifact: reportRel }))
    } else if (!report.fresh && report.staleReason === 'unreadable') {
      blockers.push(makeIssue('report-unreadable', 'отчёт не читается', { category: 'report', blocking: true, artifact: reportRel }))
    }
  }
  if (stage !== 'done' && report.fresh && stage !== 'unknown') {
    for (const ac of report.statuses.fail) {
      blockers.push(makeIssue('report-fail', `${ac}: FAIL в отчёте`, { category: 'report', blocking: true, artifact: reportRel, ac }))
    }
    for (const ac of report.statuses.notTested) {
      blockers.push(makeIssue('report-not-tested', `${ac}: NOT TESTED в отчёте`, { category: 'report', blocking: true, artifact: reportRel, ac }))
    }
  }
  // Устаревшее одобрение: blocking issue, не только предупреждение (AC-016).
  if (facts.approvalStale === true && stage !== 'unknown') {
    blockers.push(makeIssue('approval-stale', 'одобрение устарело: артефакты менялись после рабочей стадии — нужен /dspec build', {
      category: 'approval', blocking: true, artifact: null,
    }))
  }
  // S2: после приёмки (done) остаточные замечания не меняют стадию и не
  // делают спеку незавершённой — они показываются предупреждениями.
  if (stage === 'done') {
    for (const blocker of blockers) {
      warnings.push({ ...blocker, blocking: false, severity: 'warning' })
    }
    blockers.length = 0
  }
  // Предупреждения: неблокирующие причины той же формы, что и блокировки.
  for (const warning of Array.isArray(facts.projectWarnings) ? facts.projectWarnings : []) {
    warnings.push(asWarning(warning, 'project-missing'))
  }
  for (const warning of Array.isArray(facts.warnings) ? facts.warnings : []) {
    warnings.push(asWarning(warning, 'legacy-done-mismatch'))
  }

  // Следующий шаг: для unknown — diagnose и `/dspec`; для review с открыто
  // готовым Г2 — fix и `/dspec <замечание>`; иначе — nextStepFor и commandForStep.
  let next
  let nextCommand
  if (stage === 'unknown') {
    next = { step: 'diagnose', text: 'состояние спеки не распознано — исправьте state.json или артефакты и повторите /dspec' }
    nextCommand = '/dspec'
  } else if (isReview && blocksGate2) {
    next = { step: 'fix', text: 'отчёт не готов к приёмке — закройте открытые AC и верните работу: /dspec <замечание>' }
    nextCommand = '/dspec <замечание>'
  } else {
    next = nextStepFor(
      stage,
      files.specOk === true,
      files.hasOpenQuestions === true,
      Array.isArray(files.missingPlan) ? files.missingPlan : [],
    )
    nextCommand = commandForStep(next.step)
  }

  const normalizedQuestions = questions.map(normalizeQuestion)
  const normalizedBlockers = blockers.map(normalizeIssue)
  const normalizedDiagnostics = diagnostics.map(normalizeIssue)
  const size = planSizeOf({
    specText: String(facts.specText ?? files.specText ?? ''),
    tasksText: String(facts.tasksText ?? ''),
    depth: facts.depth === 'quick' || files.quick === true ? 'quick' : 'full',
  })
  if (size.warnings.length > 0) {
    warnings.push(makeIssue('plan-over-budget', `объём плана вне цели: ${size.warnings.join('; ')}`, {
      category: 'plan', blocking: false, artifact: `${specRel}/functional-spec.md`,
    }))
  }
  const normalizedWarnings = warnings.map(normalizeIssue)
  const { warnings: _sizeWarnings, ...sizePublic } = size

  // S1: структурированные гейты. g1 — можно ли пройти Γ1 (ready без
  // настоящих вопросов и блокеров плана/проверок); g2 — готов ли результат к
  // Γ2 (свежий отчёт, все AC с PASS, нет блокирующих причин). done — оба
  // гейта пройдены, блокеров нет.
  const allPass = report.fresh && checks.reportOk && checks.coverageOk
    && report.statuses.fail.length === 0 && report.statuses.notTested.length === 0
  const g1Categories = new Set(['question', 'plan', 'check', 'state'])
  let g1 = { ready: false, blockers: [] }
  if (knownStage) {
    if (stage === 'working' || stage === 'review' || stage === 'done') {
      g1 = { ready: true, blockers: [] }
    } else if (stage === 'ready') {
      const relevant = normalizedBlockers.filter((item) => g1Categories.has(item.category))
      g1 = { ready: relevant.length === 0, blockers: relevant }
    }
  }
  let g2 = { ready: false, reportFresh: report.fresh, allPass, blockers: [] }
  if (stage === 'done') {
    g2 = { ready: true, reportFresh: report.fresh, allPass, blockers: [] }
  } else if (stage === 'review') {
    const relevant = normalizedBlockers.filter((item) => item.blocking !== false)
    g2 = { ready: allPass && relevant.length === 0, reportFresh: report.fresh, allPass, blockers: relevant }
  }
  gates.g1 = g1
  gates.g2 = g2

  return {
    ...contractMeta(),
    id,
    dir: workspaceRel,
    slug,
    topic,
    stage,
    nextStep: next.step,
    nextCommand,
    nextText: next.text,
    gates,
    accepted: stage === 'done',
    report,
    checks,
    progress: progressOf(facts.tasksText),
    size: sizePublic,
    openQuestions: normalizedQuestions,
    blockers: normalizedBlockers,
    warnings: normalizedWarnings,
    diagnostics: normalizedDiagnostics,
  }
}

export { normalizeStage }
