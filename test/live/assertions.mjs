/**
 * Проверки реальных артефактов opt-in live-прогона DSH. Набор не заменяет
 * живой запуск: без результата DSH он не выполняется и не считается PASS.
 */

import assert from 'node:assert/strict'

export function assertWarningScenario({ snapshot, dplan }) {
  assert.ok(snapshot, 'нет снимка warning-only')
  assert.equal(snapshot.stage, 'ready')
  assert.equal(snapshot.gates?.g1?.ready, true)
  assert.deepEqual(snapshot.gates.g1.blockers, [])
  assert.equal((snapshot.blockers ?? []).some((item) => item.code?.startsWith('project-')), false)
  const warning = (snapshot.warnings ?? []).find((item) => item.code === 'project-behind')
  assert.ok(warning, 'нет warning project-behind')
  assert.equal(warning.blocking, false)
  assert.equal(warning.autoAction?.command, '/dspec project refresh')
  assert.equal(dplan?.parked, false, 'dplan припарковал warning-only')
}

export function assertContinueScenario({ oldPointer, newPointer, state, oldBefore, oldAfter, newSessionId }) {
  assert.equal(oldBefore, oldAfter, 'старый журнал/указатель изменён')
  assert.equal(newPointer?.session?.id, newSessionId)
  assert.equal(typeof newPointer?.spec, 'string')
  assert.notEqual(newPointer.spec, '')
  if (oldPointer?.session?.id) assert.notEqual(newSessionId, oldPointer.session.id)
  assert.equal(state?.stage, 'done')
  assert.equal(typeof state?.acceptedAt, 'string')
  assert.notEqual(state.acceptedAt, '')
}

export function assertReopenScenario({ events, error = null }) {
  assert.equal(error, null, `DSH не открыл сессию: ${String(error)}`)
  assert.ok(Array.isArray(events) && events.length > 0, 'журнал пуст')
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    assert.equal(typeof event?.data?.id, 'string')
    assert.notEqual(event.data.id.trim(), '', 'user/message без идентификатора')
  }
}

export function assertAcceptScenario({ state, snapshot, forceUsed = false }) {
  assert.equal(forceUsed, false, 'accept force не должен использоваться автоматически')
  assert.equal(state?.stage, 'done')
  assert.equal(typeof state?.acceptedAt, 'string')
  assert.notEqual(state.acceptedAt, '')
  assert.equal(snapshot?.stage, 'done')
  assert.equal(snapshot?.accepted, true)
  assert.equal((snapshot?.blockers ?? []).some((item) => item.code === 'approval-stale'), false)
}
