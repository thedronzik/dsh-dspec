/**
 * Вспомогательный адаптер снимка поверх `buildSnapshot` (исторически — для
 * панели/статуса). Активная спека, список и `/dspec status` теперь идут через
 * read-only reader `status-reader.js` (listSnapshots/getSnapshot), чтобы вопросы,
 * блокеры, диагностика и approval-stale совпадали у панели, статуса и сервиса;
 * этот модуль оставлен только для совместимости вспомогательных вызовов.
 */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import {
  normalizeState,
  reportIsFresh,
  specFiles,
} from './state.js'
import { buildSnapshot } from './spec-snapshot.js'
import { reportStatuses } from './checks.js'
import { specTopic } from './stage-message.js'
import { projectReport, projectState } from './project.js'
import { approvalIsStale } from './approval.js'
import { isUnknownStage } from './status-reader.js'

/** Проблемы отчёта/покрытия для фактов снимка (как в checksFor, но по фактам). */
async function reportProblemsOf(specDir) {
  const { checkReport, checkReportCoverage } = await import('./checks.js')
  const read = async (name) => {
    try { return await readFile(path.join(specDir, name), 'utf8') } catch { return null }
  }
  const [specText, reportText] = await Promise.all([read('functional-spec.md'), read('verification-report.md')])
  if (reportText === null) return { reportProblems: [], coverageProblems: [] }
  return {
    reportProblems: checkReport(reportText, { requireEvidence: true }).problems ?? [],
    coverageProblems: specText === null ? [] : (checkReportCoverage(reportText, specText).problems ?? []),
  }
}

/** Свежесть отчёта + статусы. */
async function reportFact(specDir, state, hasReport) {
  const staleAtRaw = typeof state?.reportStaleAt === 'string' ? state.reportStaleAt.trim() : ''
  const staleAt = Number.isFinite(Date.parse(staleAtRaw)) ? staleAtRaw : null
  const fact = {
    exists: hasReport === true,
    fresh: false,
    staleReason: hasReport === true ? 'unreadable' : 'missing',
    statuses: { fail: [], notTested: [] },
    staleAt,
  }
  if (!fact.exists) return fact
  const file = path.join(specDir, 'verification-report.md')
  const fresh = reportIsFresh(specDir, state)
  if (!fresh) {
    try {
      const info = await stat(file)
      fact.staleReason = staleAt !== null && info.mtimeMs < Date.parse(staleAt) ? 'stale' : 'unreadable'
    } catch {
      fact.exists = false
      fact.staleReason = 'missing'
    }
    return fact
  }
  try {
    const text = await readFile(file, 'utf8')
    fact.fresh = true
    fact.staleReason = null
    fact.statuses = reportStatuses(text)
  } catch {
    fact.fresh = false
    fact.staleReason = 'unreadable'
  }
  return fact
}

/**
 * Снимок одной спеки для панели/`/dspec status`: активная спека имеет state
 * сессии (слитую с state.json спеки), список — собственный state.json спеки.
 *
 * @param {{ workspace: string, config: object, spec: { dir: string, id?: string, slug?: string },
 *   state?: object, specs?: Array<{ dir: string, id?: string, slug?: string }>, project?: object }} input
 * @returns {Promise<object>} SpecStatusSnapshot.
 */
export async function presentSnapshot(input) {
  const { workspace, config, spec } = input ?? {}
  const specDir = input?.specDir ?? path.join(path.resolve(workspace, config?.specsDir ?? 'context/spec'), spec.dir)
  const specRel = path.relative(workspace, specDir).split(path.sep).join('/')
  const state = input.state ?? {}
  // Сырой state.json с неизвестной стадией не маскируется под draft: снимок
  // той же формы, что у сервиса (`stateProblem`), и stage: 'unknown'.
  const stateProblem = isUnknownStage(state.stage) ? 'unknown' : null
  const files = specFiles(specDir, state)
  const hasReport = files.hasReport === true
  const problems = await reportProblemsOf(specDir)
  const report = await reportFact(specDir, state, hasReport)
  const topic = await specTopic(specDir, spec.slug ?? '')
  const localConfig = input.localConfig ?? config ?? {}
  const project = input.project ?? projectState(workspace, config?.specsDir ?? 'context/spec', localConfig)
  const projectText = projectReport(project)
  const projectWarnings = projectText === '' ? [] : [{
    code: { missing: 'project-missing', over: 'project-over', stale: 'project-stale', behind: 'project-behind' }[project.level] ?? 'project-unreadable',
    category: 'project',
    severity: 'warning',
    blocking: false,
    message: projectText,
    questionId: null,
    artifact: path.relative(workspace, project.path).split(path.sep).join('/') || 'PROJECT.md',
    line: null,
    ac: null,
  }]
  const warnings = []
  if (state.stage === 'done' || state.stage === 'completed') {
    const acceptedAt = typeof state.acceptedAt === 'string' ? state.acceptedAt.trim() : ''
    const recordedStage = typeof state.stage === 'string' ? state.stage.trim() : ''
    if (acceptedAt === '' && recordedStage === '' && files.specStatus === 'Completed') {
      warnings.push({
        code: 'legacy-accepted-by-artifact',
        category: 'legacy',
        severity: 'warning',
        blocking: false,
        message: 'закрыто по артефакту без отметки приёмки: Status: Completed есть, acceptedAt в state.json нет — /dspec accept не записывал решение',
        questionId: null,
        artifact: null,
        line: null,
        ac: null,
      })
    }
  }
  // Устаревшее одобрение — как в панели: общая проверка по отпечатку
  // артефактов (только чтение), чтобы снимок панели совпал с сервисом.
  const approvalStale = input.approvalStale ?? (await approvalIsStale(specDir, normalizeState(state)))
  // id/slug — из переданной спеки или из имени каталога `NNN-slug`
  // (панель и статус знают спеку по каталогу, а не только по state.json).
  const legacyDir = /^(\d+)-(.+)$/.exec(path.basename(specDir))
  const id = String(spec.id ?? '').trim() || legacyDir?.[1] || ''
  const slug = String(spec.slug ?? '').trim() || legacyDir?.[2] || ''
  const snapshot = buildSnapshot({
    workspaceRel: specRel,
    specRel,
    id,
    slug,
    topic,
    state,
    stateProblem,
    files: {
      ...files,
      reportProblems: problems.reportProblems,
      coverageProblems: problems.coverageProblems,
      questions: [],
    },
    tasksText: files.tasksText,
    report,
    approvalStale,
    projectWarnings,
    warnings,
  })
  return snapshot
}


