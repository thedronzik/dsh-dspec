/**
 * S2: done после приёмки не становится unknown/блокированным из-за остаточных
 * замечаний; progress-отметки и отчёт не меняют одобренный объём.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { approvalDrifted, approvalIsStale, artifactsHash } from '../../lib/approval.js'
import { createStatusService } from '../../lib/status-service.js'
import { REPORT_PASS, assertShape, specText, tasksText, writeSpec } from './status-fixtures.mjs'

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-done-'))
  const service = createStatusService({})

  await test('S2: done остаётся done; остаточное замечание — предупреждение, accepted=true', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-done', {
        spec: specText({ status: 'Completed' }),
        tasks: tasksText(true),
        report: REPORT_PASS,
        state: { stage: 'done', acceptedAt: '2026-12-07T09:00:00.000Z', approvalHash: 'deadbeef' },
      })
      const dir = path.join(ws, 'context', 'spec', '001-done')
      const snap = (await service.get(ws, '001-done')).snapshot
      assertShape(snap)
      assert.equal(snap.stage, 'done')
      assert.equal(snap.accepted, true)
      assert.deepEqual(snap.blockers, [])
      assert.equal(snap.nextStep, 'done')
      assert.equal(snap.gates.g1.ready, true)
      assert.equal(snap.gates.g2.ready, true)
      const stale = snap.warnings.find((w) => w.code === 'approval-stale')
      assert.ok(stale, 'после accept дрейф одобрения — предупреждение')
      assert.equal(stale.blocking, false)
      assert.equal(stale.severity, 'warning')
      // Команды больше не считают одобрение устаревшим на done.
      const state = { stage: 'done', approvalHash: 'deadbeef' }
      assert.equal(await approvalIsStale(dir, state), false)
      assert.equal(await approvalDrifted(dir, state), true)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S2: отметки хода работ не делают одобрение устаревшим на review', async () => {
    const ws = await workspace()
    try {
      const dir = await writeSpec(ws, '001-marks', {
        tasks: tasksText(false),
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const hash = await artifactsHash(dir)
      await writeFile(path.join(dir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: hash,
      }), 'utf8')
      // Ход работ: задачи закрыты, одна перенесена на приёмку (текст тот же).
      const marked = tasksText(false)
        .replace('- [ ] T-002', '- [-] T-002')
        .replaceAll('- [ ]', '- [x]')
      await writeFile(path.join(dir, 'tasks.md'), marked, 'utf8')
      await writeFile(path.join(dir, 'verification-report.md'), REPORT_PASS, 'utf8')
      assert.equal(await approvalIsStale(dir, { stage: 'review', approvalHash: hash }), false)
      const snap = (await service.get(ws, '001-marks')).snapshot
      assert.equal(snap.stage, 'review')
      assert.equal(snap.blockers.some((b) => b.code === 'approval-stale'), false)
      assert.equal(snap.gates.g2.ready, true)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
