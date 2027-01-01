/**
 * Публичный контракт снимка dspecStatus: версия, возможности, перечисления,
 * стабильные коды причин и общие формы Question/Issue/SpecStatusSnapshot.
 *
 * Модуль не знает о конкретных потребителях: версия — целое, ломающее
 * изменение поднимает её, аддитивные поля сохраняют версию и объявляются
 * через capabilities и docs/status-contract.md.
 */

/** Версия контракта: целое >= 1. Версия 3 — advisory-действия, binding и size. */
export const CONTRACT_VERSION = 3

/** Обязательные возможности контракта; одинаковы у сервиса и у снимка. */
export const CAPABILITIES = Object.freeze([
  'structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates',
  'advisory-warning-actions', 'continue-binding-confirmation', 'plan-size',
])

/** Пять стадий жизненного цикла плюс `unknown` для невалидного состояния. */
export const SNAPSHOT_STAGES = Object.freeze(['draft', 'ready', 'working', 'review', 'done', 'unknown'])

/** Внутренние шаги снимка (nextStep). */
export const NEXT_STEPS = Object.freeze(['spec', 'gate1', 'implement', 'verify', 'gate2', 'done', 'fix', 'diagnose'])

/** Значения гейтов Г1 и Г2. */
export const GATE_STATES = Object.freeze({ gate1: ['approved', 'pending'], gate2: ['ready', 'pending'] })

/** Явные причины несвежего отчёта. */
export const STALE_REASONS = Object.freeze(['missing', 'stale', 'unreadable'])

/** Источники вопросов; `interactive` зарезервирован для сохранённых записей. */
export const QUESTION_SOURCES = Object.freeze(['needs-clarification', 'interactive', 'gate'])

/** Категории структурных причин (Issue.category). */
export const ISSUE_CATEGORIES = Object.freeze([
  'question', 'check', 'plan', 'gate', 'approval', 'report', 'state', 'read', 'legacy', 'project', 'lookup',
])

/** Важность причины (Issue.severity). */
export const ISSUE_SEVERITIES = Object.freeze(['error', 'warning', 'info'])

/**
 * Стабильные коды блокировок. Минимум из tech-considerations §2 плюс
 * `gate-unavailable` (Г2 ждёт недостающего отчёта) и `project-missing`
 * (нет PROJECT.md — информация, не блокировка).
 */
export const BLOCKER_CODES = Object.freeze([
  'open-question', 'gate-pending', 'gate-unavailable', 'plan-missing',
  'check-spec', 'check-tasks', 'check-report', 'check-coverage',
  'report-missing', 'report-stale', 'report-unreadable', 'report-fail', 'report-not-tested',
  'approval-stale', 'state-unknown', 'state-invalid', 'state-contradictory',
  'lookup-not-found', 'lookup-ambiguous', 'project-missing',
])

/** Стабильные коды предупреждений (неблокирующие причины). */
export const WARNING_CODES = Object.freeze([
  'project-missing', 'project-over', 'project-stale', 'project-behind', 'project-unreadable',
  'legacy-done-mismatch', 'legacy-accepted-by-artifact',
  'artifact-over-budget', 'plan-over-budget',
])

/**
 * Безопасные действия, которые потребитель может выполнить перед гейтом.
 * Dspec только объявляет действие: команда остаётся штатной и ограниченной
 * собственными правами, а предупреждение не становится блокером.
 */
export const AUTO_ACTIONS = Object.freeze({
  'project-refresh': Object.freeze({
    id: 'project-refresh',
    command: '/dspec project refresh',
    safe: true,
    requiresModelTurn: true,
  }),
})

/** Диагностические коды: битые элементы каталога, чужие файлы, чтение. */
export const DIAGNOSTIC_CODES = Object.freeze([
  'foreign-entry', 'state-invalid', 'state-unknown', 'state-contradictory', 'read-error',
])

/** Код причины (Issue.code) → категория по умолчанию: префикс кода. */
export function categoryOf(code) {
  switch (code) {
    case 'open-question': return 'question'
    case 'gate-pending': return 'gate'
    case 'plan-missing': return 'plan'
    case 'approval-stale': return 'approval'
    case 'report-missing': case 'report-stale': case 'report-unreadable': case 'report-fail': case 'report-not-tested':
      return 'report'
    case 'project-missing': case 'project-over': case 'project-stale': case 'project-behind': case 'project-unreadable':
      return 'project'
    case 'legacy-done-mismatch': case 'legacy-accepted-by-artifact': return 'legacy'
    default:
      if (code.startsWith('check-')) return 'check'
      if (code.startsWith('state-')) return 'state'
      if (code.startsWith('lookup-')) return 'lookup'
      if (code.startsWith('read-') || code.startsWith('foreign-')) return 'read'
      return 'read'
  }
}

/** Важность причины по умолчанию: блокировка — ошибка, иначе предупреждение. */
export function severityOf(blocking) {
  return blocking ? 'error' : 'warning'
}

/** Нормализация безопасного действия: null или полная стабильная форма. */
export function normalizeAutoAction(action) {
  const input = action !== null && typeof action === 'object' ? action : null
  if (input === null || typeof input.id !== 'string' || input.id === '') return null
  const known = Object.hasOwn(AUTO_ACTIONS, input.id) ? AUTO_ACTIONS[input.id] : null
  if (known === null || input.command !== known.command || input.safe !== true) return null
  return { ...known }
}

/**
 * Нормализация причины к полной форме Issue: обязательные поля всегда
 * присутствуют (null/false), строковые поля не undefined.
 * @param {object} issue
 * @returns {object}
 */
export function normalizeIssue(issue) {
  const input = issue !== null && typeof issue === 'object' ? issue : {}
  const code = String(input.code ?? '')
  const blocking = input.blocking === true
  return {
    code,
    category: ISSUE_CATEGORIES.includes(input.category) ? input.category : categoryOf(code),
    severity: ISSUE_SEVERITIES.includes(input.severity) ? input.severity : severityOf(blocking),
    blocking,
    message: String(input.message ?? ''),
    questionId: typeof input.questionId === 'string' && input.questionId !== '' ? input.questionId : null,
    artifact: typeof input.artifact === 'string' && input.artifact !== '' ? input.artifact : null,
    line: Number.isInteger(input.line) && input.line > 0 ? input.line : null,
    ac: typeof input.ac === 'string' && input.ac !== '' ? input.ac : null,
    autoAction: normalizeAutoAction(input.autoAction),
  }
}

/** Создать Issue из краткой записи. */
export function makeIssue(code, message, extra = {}) {
  return normalizeIssue({ code, message, ...extra })
}

/**
 * Нормализация вопроса: `resolved` сохраняется явно, остальные поля — по форме.
 * @param {object} question
 * @returns {object}
 */
export function normalizeQuestion(question) {
  const input = question !== null && typeof question === 'object' ? question : {}
  return {
    id: String(input.id ?? ''),
    text: String(input.text ?? ''),
    source: QUESTION_SOURCES.includes(input.source) ? input.source : 'interactive',
    blocking: input.blocking === true,
    state: input.state === 'resolved' ? 'resolved' : 'open',
    artifact: typeof input.artifact === 'string' && input.artifact !== '' ? input.artifact : null,
    line: Number.isInteger(input.line) && input.line > 0 ? input.line : null,
  }
}

/** Метаданные сервиса и снимка: версия и возможности. */
export function contractMeta() {
  return { contractVersion: CONTRACT_VERSION, capabilities: [...CAPABILITIES] }
}
