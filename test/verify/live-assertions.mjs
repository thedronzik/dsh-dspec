/** S8: live-проверки действительно ловят три P0-дефекта и ручной force. */

import assert from 'node:assert/strict'

import {
  assertAcceptScenario, assertContinueScenario, assertReopenScenario, assertWarningScenario,
} from '../live/assertions.mjs'

const goodWarning = {
  snapshot: {
    stage: 'ready',
    gates: { g1: { ready: true, blockers: [] } },
    blockers: [],
    warnings: [{ code: 'project-behind', blocking: false, autoAction: { command: '/dspec project refresh' } }],
  },
  dplan: { parked: false },
}

export async function run({ test }) {
  await test('S8: live assertions проходят на корректных артефактах', () => {
    assertWarningScenario(goodWarning)
    assertContinueScenario({
      oldPointer: { spec: '001-demo', session: { id: 'old' } },
      newPointer: { spec: '001-demo', session: { id: 'new' } },
      oldBefore: 'same',
      oldAfter: 'same',
      newSessionId: 'new',
      state: { stage: 'done', acceptedAt: '2026-12-07T09:00:00.000Z' },
    })
    assertReopenScenario({ events: [{ type: 'user/message', data: { id: 'msg-1', role: 'user' } }] })
    assertAcceptScenario({
      state: { stage: 'done', acceptedAt: '2026-12-07T09:00:00.000Z' },
      snapshot: { stage: 'done', accepted: true, blockers: [] },
    })
  })

  await test('S8: live assertions падают на warning-парковке, подмене чата, id-less событии и force', () => {
    assert.throws(() => assertWarningScenario({ ...goodWarning, dplan: { parked: true } }))
    assert.throws(() => assertWarningScenario({ ...goodWarning, snapshot: { ...goodWarning.snapshot, gates: { g1: { ready: false, blockers: [] } } } }))
    assert.throws(() => assertContinueScenario({
      oldPointer: { session: { id: 'old' } }, newPointer: { spec: '001-demo', session: { id: 'old' } },
      oldBefore: 'before', oldAfter: 'after', newSessionId: 'old',
      state: { stage: 'done', acceptedAt: 'x' },
    }))
    assert.throws(() => assertReopenScenario({ events: [{ type: 'user/message', data: { role: 'user' } }] }))
    assert.throws(() => assertReopenScenario({ events: [], error: 'lacks an identified message' }))
    assert.throws(() => assertAcceptScenario({
      state: { stage: 'done', acceptedAt: 'x' }, snapshot: { stage: 'done', accepted: true, blockers: [] }, forceUsed: true,
    }))
  })
}
