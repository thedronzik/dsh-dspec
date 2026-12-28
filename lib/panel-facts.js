/**
 * Helper панели для общего снимка: причина стадии draft и прежние строки
 * предупреждений из структурных причин снимка. Вынесено из `panel.js`, чтобы
 * модуль не превышал лимит 400 строк.
 */

import { draftReasonsFromFiles } from './state.js'

/**
 * Причина стадии `draft` (как раньше в панели): строка из проверок в
 * фиксированном порядке — вопросы, затем первая проблема `tasks.md`, затем
 * спека и неполный план (AC-016). Порядок даёт `draftReasonsFromFiles`.
 */
export function draftReasonOf(files) {
  if (files?.hasSpec === false) return 'спека не заполнена'
  const reasons = draftReasonsFromFiles(files)
  if (reasons.length === 0 && files?.specOk === false) return 'спека не заполнена'
  return reasons.slice(0, 2).join('; ')
}

/** Строки предупреждений панели из снимка: прежние формулировки и порядок. */
export function panelWarningLines(snapshot) {
  const warnings = []
  // Одобрение устарело — первым (как раньше), затем legacy-предупреждения.
  for (const item of snapshot?.blockers ?? []) {
    if (item?.code === 'approval-stale' && typeof item.message === 'string') warnings.push(item.message)
  }
  for (const item of snapshot?.warnings ?? []) {
    if (typeof item?.message === 'string' && item.message !== '') warnings.push(item.message)
  }
  const fail = snapshot?.report?.statuses?.fail ?? []
  const notTested = snapshot?.report?.statuses?.notTested ?? []
  const open = [...fail, ...notTested.map((ac) => `${ac}: NOT TESTED`)]
  if (open.length > 0 && snapshot?.stage !== 'done') {
    warnings.unshift(`⚠️ незакрытые AC: ${open.join(', ')} — вернуть в работу: /dspec <замечание>`)
  }
  return warnings
}

/**
 * Закрытие без приёмки в state.json (FR-007, спека 026): предупреждение только
 * для legacy-спеки, где `Status: Completed` в артефакте — единственный признак
 * `done` (stage нет, acceptedAt нет). Стадия остаётся `done`, а решение
 * объясняется. Логика перенесена сюда из `panel.js` при переводе панели на
 * общий снимок.
 * @param {{ stage: string, state: object, specStatus?: string }} input
 * @returns {string} пустая строка, если приёмка подтверждена состоянием.
 */
export function acceptedByArtifactWarning({ stage, state, specStatus = '' }) {
  if (String(stage ?? '').trim() !== 'done') return ''
  const acceptedAt = typeof state?.acceptedAt === 'string' ? state.acceptedAt.trim() : ''
  const recordedStage = typeof state?.stage === 'string' ? state.stage.trim() : ''
  if (acceptedAt !== '' || recordedStage !== '' || specStatus !== 'Completed') return ''
  return 'закрыто по артефакту без отметки приёмки: Status: Completed есть, acceptedAt в state.json нет — /dspec accept не записывал решение'
}

/** Строка проекта для панели: первое project-предупреждение снимка. */
export function projectLineOf(snapshot) {
  return (snapshot?.warnings ?? []).find((item) => item?.category === 'project')?.message ?? ''
}
