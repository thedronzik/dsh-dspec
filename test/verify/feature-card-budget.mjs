/** S6: карточка фичи и мягкие бюджеты артефактов. */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { artifactBudgetWarnings } from '../../lib/artifact-budgets.js'
import { buildFeatureCard } from '../../lib/feature-card.js'
import { createStatusService } from '../../lib/status-service.js'
import { buildStageMessage } from '../../lib/stage-message.js'
import { REPORT_PASS, specText, tasksText, writeSpec } from './status-fixtures.mjs'

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-card-'))

  await test('S6: карточка фичи компактна и содержит FR/AC/слайсы', () => {
    const card = buildFeatureCard({
      specRel: 'context/spec/001-demo',
      stage: 'working',
      topic: 'Демо',
      depth: 'quick',
      specText: specText(),
      tasksText: tasksText(),
    })
    assert.match(card, /context\/spec\/001-demo/)
    assert.match(card, /FR-001/)
    assert.match(card, /AC-001/)
    assert.match(card, /Slice 1/)
    assert.match(card, /только по ссылкам/)
    assert.ok(card.length <= 1600)
  })

  await test('S6: превышение бюджета — предупреждение, стадия и проверки не меняются', async () => {
    const ws = await workspace()
    try {
      const dir = await writeSpec(ws, '001-budget', {
        spec: specText(),
        tasks: tasksText(),
        report: REPORT_PASS,
        state: { stage: 'ready' },
      })
      await mkdir(path.join(dir), { recursive: true })
      await writeFile(path.join(dir, 'technical-considerations.md'), `${'строка\n'.repeat(300)}`, 'utf8')
      const warnings = await artifactBudgetWarnings(dir, 'context/spec/001-budget', { artifactMaxLines: 50 })
      assert.ok(warnings.some((item) => item.code === 'artifact-over-budget' && item.blocking === false))
      const snap = (await createStatusService({}).get(ws, '001-budget')).snapshot
      assert.equal(snap.stage, 'ready')
      assert.ok(snap.warnings.some((item) => item.code === 'artifact-over-budget'))
      assert.equal(snap.blockers.some((item) => item.code === 'artifact-over-budget'), false)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S5/S6/S7: промпт build получает глубину, решение ревью и карточку', async () => {
    const message = await buildStageMessage({
      stage: 'build',
      specDir: 'context/spec/001-demo',
      topic: 'Демо',
      specsDir: 'context/spec',
      depth: 'quick',
      depthReason: 'короткая постановка',
      reviewRequired: false,
      reviewReason: 'нет риск-сигналов',
      review: 'advisory',
      featureCard: 'Карточка фичи: context/spec/001-demo',
    })
    assert.match(message, /Ревью по решению движка: \*\*нет\*\* \(нет риск-сигналов\)/)
    assert.match(message, /Карточка фичи: context\/spec\/001-demo/)
    assert.doesNotMatch(message, /\{\{[A-Z_]+\}\}/)
  })
}
