/** S7: ревью по риску — субагент только для рискованных изменений. */

import assert from 'node:assert/strict'

import { classifyReviewRisk, reviewDecision, REVIEW_RISK_MODES } from '../../lib/review-risk.js'
import { DEFAULTS } from '../../lib/config-schema.js'

export async function run({ test }) {
  await test('S7: классификация риска по файлам и тексту', () => {
    assert.deepEqual([...REVIEW_RISK_MODES], ['auto', 'always', 'never'])
    assert.equal(classifyReviewRisk({ files: ['src/storage/schema.js'] }).risky, true)
    assert.equal(classifyReviewRisk({ text: 'Пересчитать денежные суммы и округление' }).risky, true)
    assert.equal(classifyReviewRisk({ text: 'Проверить права доступа и роли' }).risky, true)
    assert.equal(classifyReviewRisk({ text: 'Добавить команду list и вывод таблицы' }).risky, false)
  })

  await test('S7: решение auto/always/never и причина', () => {
    assert.equal(DEFAULTS.reviewRisk, 'auto')
    const risky = reviewDecision({ review: 'advisory', reviewRisk: 'auto', text: 'миграция storage' })
    assert.equal(risky.required, true)
    assert.match(risky.reason, /риск:/)
    const calm = reviewDecision({ review: 'advisory', reviewRisk: 'auto', text: 'Добавить команду list' })
    assert.equal(calm.required, false)
    assert.match(calm.reason, /нет риск-сигналов/)
    assert.equal(reviewDecision({ review: 'off', reviewRisk: 'auto', text: 'миграция storage' }).required, false)
    assert.equal(reviewDecision({ review: 'advisory', reviewRisk: 'never', text: 'миграция storage' }).required, false)
    // always — прежний порог слайсов.
    assert.equal(reviewDecision({ review: 'blocking', reviewRisk: 'always', reviewMinSlices: 5, sliceCount: 5 }).required, true)
    assert.equal(reviewDecision({ review: 'blocking', reviewRisk: 'always', reviewMinSlices: 5, sliceCount: 2 }).required, false)
    // Выбор ревью не маскирует FAIL: режим остаётся каким задан.
    assert.match(reviewDecision({ review: 'blocking', reviewRisk: 'auto', text: 'миграция storage' }).mode, /auto/)
  })
}
