/**
 * Ревью по риску: субагент-ревьюер запускается только для рискованных
 * изменений (хранение/схема, деньги, доступы, секреты) или явного always.
 * Решение и причина фиксируются в артефакте/телеметрии и не маскируют FAIL.
 */

export const REVIEW_RISK_MODES = Object.freeze(['auto', 'always', 'never'])

const RISK_RULES = [
  { reason: 'хранение/схема', re: /(schema|схем[аы]|миграц|migration|storage|хранилищ|persist|sqlite|база\s+данных|\bdb\b)/iu },
  { reason: 'денежные расчёты', re: /(денеж|деньг|сумм[аы]|округл|round|currency|валют|payment|платеж|price|цена|стоимост|budget|лимит)/iu },
  { reason: 'права доступа', re: /(auth|авториз|аутентиф|permission|прав[ао]\s+доступ|acl|\brole\b|роль|доступ)/iu },
  { reason: 'секреты/крипто', re: /(секрет|secret|crypto|шифр|токен|token|парол)/iu },
]

/** Классификация по тексту и затронутым файлам: { risky, reasons }. */
export function classifyReviewRisk({ text = '', files = [] } = {}) {
  const haystack = `${String(text ?? '')}\n${(Array.isArray(files) ? files : []).join('\n')}`
  const reasons = []
  for (const rule of RISK_RULES) {
    if (rule.re.test(haystack) && !reasons.includes(rule.reason)) reasons.push(rule.reason)
  }
  return { risky: reasons.length > 0, reasons }
}

/**
 * Решение о ревью для этапа build/verify.
 * @returns {{ required: boolean, mode: string, reason: string }}
 */
export function reviewDecision({
  review = 'advisory',
  reviewRisk = 'auto',
  reviewMinSlices = 5,
  sliceCount = 0,
  text = '',
  files = [],
} = {}) {
  const mode = review === 'off' ? 'off' : (REVIEW_RISK_MODES.includes(reviewRisk) ? reviewRisk : 'auto')
  if (review === 'off') return { required: false, mode: 'off', reason: 'ревью отключено настройкой review=off' }
  if (mode === 'never') return { required: false, mode: 'never', reason: 'ревью отключено настройкой reviewRisk=never' }
  if (mode === 'always') {
    const required = Number(sliceCount) >= Number(reviewMinSlices)
    return {
      required,
      mode: 'always',
      reason: required ? `always и слайсов ${sliceCount} ≥ ${reviewMinSlices}` : `always, но слайсов ${sliceCount} < ${reviewMinSlices}`,
    }
  }
  const risk = classifyReviewRisk({ text, files })
  if (risk.risky) return { required: true, mode: 'auto', reason: `риск: ${risk.reasons.join(', ')}` }
  return { required: false, mode: 'auto', reason: 'нет риск-сигналов (хранение, деньги, доступы, секреты)' }
}
