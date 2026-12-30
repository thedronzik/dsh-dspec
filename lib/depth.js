/**
 * Адаптивная глубина спеки: depth: auto | quick | full.
 *
 * `quick` здесь — компактный полный план (3–5 AC, 1–2 слайса, 2–4 задачи), а
 * не legacy-режим `mode: quick` без tech/tasks. `auto` выбирает quick для
 * короткой постановки без риск-сигналов; рискованные и крупные задачи идут в
 * full. Решение детерминировано и объясняется причиной.
 */

export const DEPTHS = Object.freeze(['auto', 'quick', 'full'])

/** Риск-сигналы: хранение/схема, деньги, доступы, секреты. */
const RISK_RE = /(schema|схем[аы]|миграц|migration|storage|хранилищ|persist|sqlite|денеж|деньг|сумм[аы]|округл|round|currency|валют|payment|платеж|auth|авториз|доступ|permission|прав[ао]\s+доступ|acl|\brole\b|секрет|secret|crypto|шифр|токен|token)/iu

/** Файлы, явно упомянутые в постановке: путь с расширением. */
const FILE_RE = /[A-Za-z0-9_./-]+\.(?:[cm]?js|tsx?|jsx|json|md|css|html|py|go|rs|cs)\b/gu

/**
 * @param {{ configured?: string, requestText?: string, fileCount?: number }} input
 * @returns {{ depth: 'quick'|'full', reason: string }}
 */
export function chooseDepth({ configured = 'auto', requestText = '', fileCount = 0 } = {}) {
  const mode = DEPTHS.includes(configured) ? configured : 'auto'
  if (mode === 'quick') return { depth: 'quick', reason: 'задано depth=quick' }
  if (mode === 'full') return { depth: 'full', reason: 'задано depth=full' }
  const text = String(requestText ?? '').trim()
  const risk = RISK_RE.exec(text)
  if (risk !== null) return { depth: 'full', reason: `риск-сигнал: ${risk[0]}` }
  const files = Math.max(Number(fileCount) || 0, [...text.matchAll(FILE_RE)].length)
  if (text === '') return { depth: 'full', reason: 'нет описания задачи — полный режим' }
  if (text.length <= 1200 && files <= 2) return { depth: 'quick', reason: 'короткая постановка без риск-сигналов' }
  return { depth: 'full', reason: text.length > 1200 ? 'длинная постановка' : 'затронуто больше двух файлов' }
}

/** Краткая подсказка для промпта этапа plan. */
export function depthTargets(depth) {
  return depth === 'quick'
    ? 'quick: 3–5 AC, 1–2 слайса, 2–4 задачи; общий контракт CLI/HTTP не повторяй — вынеси в PROJECT.md или базовую спеку'
    : 'full: полный объём по требованиям; не сокращай AC под результат'
}
