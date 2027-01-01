/** S4 recheck: одно ревью на фичу, permit и компактный пакет ревьюера. */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import {
  allocateReview, buildReviewPack, consumeReviewPermit, filesFromTasks, isReviewerCall,
  issueReviewPermit, reviewLedgerPath, writeReviewPack,
} from '../../lib/review-ledger.js'
import { buildStageMessage } from '../../lib/stage-message.js'

export async function run({ test, tmp }) {
  await test('S4: ревью резервируется один раз, повторный build не получает второй permit', async () => {
    const ws = await mkdtemp(path.join(tmp, 'dspec-review-ledger-'))
    try {
      const specDir = path.join(ws, 'context', 'spec', '001-demo')
      const first = await allocateReview({ workspace: ws, specDir, sessionId: 's1', reasons: ['риск: деньги'], files: ['src/a.js'] })
      const second = await allocateReview({ workspace: ws, specDir, sessionId: 's2', reasons: ['риск: деньги'], files: ['src/a.js'] })
      assert.equal(first.allocated, true)
      assert.equal(second.allocated, false)
      assert.equal(second.ledger.allocationId, first.ledger.allocationId)
      assert.equal(second.ledger.sessionId, 's1')
      const saved = JSON.parse(await readFile(reviewLedgerPath(ws, specDir), 'utf8'))
      assert.equal(saved.status, 'allocated')
      issueReviewPermit(specDir, first.ledger.allocationId)
      assert.equal(consumeReviewPermit(specDir), true, 'первый ревьюер должен пройти')
      assert.equal(consumeReviewPermit(specDir), false, 'второй ревьюер должен быть запрещён')
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S4: reviewer-вызовы отличаются от coder-субагентов', () => {
    assert.equal(isReviewerCall({ name: 'subagent', arguments: { prompt: 'Реализовать Slice 1' } }), false)
    assert.equal(isReviewerCall({ name: 'subagent', arguments: { prompt: 'Проведи слепое ревью' } }), true)
    assert.equal(isReviewerCall({ name: 'subagent', arguments: { prompt: 'dspec-review:001-demo' } }), true)
    assert.equal(isReviewerCall({ name: 'delegate', arguments: { library_id: 'reviewer' } }), true)
  })

  await test('S4: пакет ревьюера содержит AC и файлы, но не полную спеку; маркер без шаблонных дыр', async () => {
    const ws = await mkdtemp(path.join(tmp, 'dspec-review-pack-'))
    try {
      const specDir = path.join(ws, 'context', 'spec', '001-demo')
      const full = '# Functional Specification\n\n## Why\n' + 'Очень длинное описание. '.repeat(400)
        + '\n- [ ] AC-001 — When запуск, then результат.\n- [ ] AC-002 — When ошибка, then код 2.\n'
      const pack = buildReviewPack({ specRel: 'context/spec/001-demo', reasons: ['риск: деньги'], files: ['src/a.js'], specText: full })
      assert.match(pack, /AC-001/)
      assert.match(pack, /src\/a\.js/)
      assert.doesNotMatch(pack, /Очень длинное описание/)
      assert.ok(pack.length <= 8000)
      assert.deepEqual(filesFromTasks('- [ ] T-001 — тест [Agent: coder] src/a.js\n'), ['src/a.js'])
      const allocation = await allocateReview({ workspace: ws, specDir, reasons: ['риск: деньги'], files: ['src/a.js'] })
      const rel = await writeReviewPack({ workspace: ws, specDir, ledger: allocation.ledger, specText: full, files: ['src/a.js'], reasons: ['риск: деньги'] })
      assert.match(rel, /^\.dspec\/reviews\//)
      const message = await buildStageMessage({
        stage: 'build', specDir: 'context/spec/001-demo', topic: 'Демо', specsDir: 'context/spec',
        reviewRequired: true, reviewReason: 'риск: деньги', reviewPack: rel, reviewMarker: 'dspec-review:001-demo',
        review: 'advisory', depth: 'quick', featureCard: 'Карточка фичи',
      })
      assert.match(message, /dspec-review:001-demo/)
      assert.match(message, /\.dspec\/reviews\//)
      assert.doesNotMatch(message, /\{\{[A-Z_]+\}\}/)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
