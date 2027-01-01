/**
 * Бюджет объёма одной фичи: AC, слайсы, задачи и дубли текста AC.
 * Бюджет — не новый гейт: превышение даёт предупреждение и повод переписать
 * план, а обязательные AC и трассировка не удаляются.
 */

import { parseSlices } from './markdown.js'

export const PLAN_BUDGETS = Object.freeze({
  quick: Object.freeze({ acMin: 3, acMax: 5, slicesMax: 2, tasksMax: 4 }),
  full: Object.freeze({ acMin: 6, acMax: 8, slicesMax: 2, tasksMax: 7 }),
})

function digest(text) {
  return String(text ?? '').replace(/\bAC-\d{3}\b/gu, 'AC').replace(/\s+/gu, ' ').trim().toLowerCase()
}

/** Посчитать AC и найти дубли по нормализованному тексту. */
export function countAcceptance(specText) {
  const acs = []
  for (const line of String(specText ?? '').split(/\r?\n/u)) {
    const match = /^[ \t]*(?:[-*][ \t]*\[[ xX-]\][ \t]*)?(AC-\d{3})\b[ \t]*[—:-]?[ \t]*(.*)$/u.exec(line)
    if (match === null) continue
    acs.push({ id: match[1], text: match[2].trim() })
  }
  const ids = new Set(acs.map((item) => item.id))
  const seen = new Map()
  const duplicates = []
  for (const item of acs) {
    const key = digest(item.text)
    if (key === '') continue
    if (seen.has(key)) duplicates.push([seen.get(key), item.id])
    else seen.set(key, item.id)
  }
  return { total: acs.length, uniqueIds: ids.size, duplicates }
}

/** Фактические размеры и нарушения целевого профиля. */
export function planSizeOf({ specText = '', tasksText = '', depth = 'full' } = {}) {
  const acceptance = countAcceptance(specText)
  const { slices } = parseSlices(tasksText)
  const tasks = slices.reduce((sum, slice) => sum + slice.tasks.length, 0)
  const limits = PLAN_BUDGETS[depth === 'quick' ? 'quick' : 'full']
  const warnings = []
  if (acceptance.total < limits.acMin) warnings.push(`AC ${acceptance.total} < ${limits.acMin} для ${depth}`)
  if (acceptance.total > limits.acMax) warnings.push(`AC ${acceptance.total} > ${limits.acMax} для ${depth}`)
  if (slices.length > limits.slicesMax) warnings.push(`слайсов ${slices.length} > ${limits.slicesMax} для ${depth}`)
  if (tasks > limits.tasksMax) warnings.push(`задач ${tasks} > ${limits.tasksMax} для ${depth}`)
  for (const [first, second] of acceptance.duplicates) warnings.push(`дубль текста ${first} и ${second}`)
  return {
    fr: new Set([...String(specText ?? '').matchAll(/\bFR-\d{3}\b/gu)].map((match) => match[0])).size,
    ac: acceptance.total,
    uniqueAc: acceptance.uniqueIds,
    duplicateAcs: acceptance.duplicates.length,
    slices: slices.length,
    tasks,
    limits,
    warnings,
  }
}
