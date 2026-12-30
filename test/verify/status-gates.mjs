/**
 * S1/S3: структурированные гейты Γ1/Γ2. Штатный гейт — не вопрос и не
 * блокер; FAIL, NOT TESTED, отсутствующий/устаревший отчёт и реальный вопрос
 * держат g2.ready/g1.ready = false с причиной.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'

import { artifactsHash } from '../../lib/approval.js'
import { readProtocolManifest } from '../../lib/protocol.js'
import { createStatusService } from '../../lib/status-service.js'
import { CAPABILITIES, CONTRACT_VERSION } from '../../lib/status-contract.js'
import {
  REPORT_FAIL, REPORT_PASS, assertShape, specText, tasksText, writeSpec,
} from './status-fixtures.mjs'

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-gates-'))
  const service = createStatusService({})

  await test('S1: ready без вопросов — g1.ready=true, openQuestions=[], gate-pending не выдаётся', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-ready', { tasks: tasksText() })
      const snap = (await service.get(ws, '001-ready')).snapshot
      assertShape(snap)
      assert.equal(snap.stage, 'ready')
      assert.equal(snap.gates.g1.ready, true)
      assert.deepEqual(snap.gates.g1.blockers, [])
      assert.deepEqual(snap.openQuestions, [])
      assert.equal(snap.blockers.some((b) => b.code === 'gate-pending'), false)
      assert.equal(snap.contractVersion, CONTRACT_VERSION)
      assert.ok(snap.capabilities.includes('structured-gates'))
      assert.equal(CONTRACT_VERSION, 2)
      const manifest = await readProtocolManifest()
      assert.equal(manifest.statusContract.version, CONTRACT_VERSION)
      assert.ok(manifest.statusContract.requiredCapabilities.includes('structured-gates'))
      assert.ok(CAPABILITIES.includes('structured-gates'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S1: реальный вопрос держит Г1, openQuestions содержит только его', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-q', {
        tasks: tasksText(),
        spec: specText({ extra: '[NEEDS CLARIFICATION: какой лимит]' }),
      })
      const snap = (await service.get(ws, '001-q')).snapshot
      assert.equal(snap.gates.g1.ready, false)
      assert.equal(snap.blockers.some((b) => b.code === 'open-question'), true)
      assert.ok(snap.openQuestions.length > 0)
      for (const q of snap.openQuestions) assert.notEqual(q.source, 'gate')
      assert.equal(snap.blockers.some((b) => b.code === 'gate-pending'), false)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S1/S3: review со свежим PASS — g2.ready=true; FAIL/NOT TESTED — false с причинами', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-pass', {
        tasks: tasksText(true),
        report: REPORT_PASS,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const passDir = path.join(ws, 'context', 'spec', '001-pass')
      const pass = (await service.get(ws, '001-pass')).snapshot
      // approvalHash не записан: на review это блокер approval-stale, поэтому
      // фиксируем правильный отпечаток и перечитываем.
      const { writeFile } = await import('node:fs/promises')
      await writeFile(path.join(passDir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: await artifactsHash(passDir),
      }), 'utf8')
      const ok = (await service.get(ws, '001-pass')).snapshot
      assert.equal(ok.gates.g2.ready, true)
      assert.equal(ok.gates.g2.reportFresh, true)
      assert.equal(ok.gates.g2.allPass, true)
      assert.deepEqual(ok.gates.g2.blockers, [])
      assert.deepEqual(ok.openQuestions, [])
      assert.equal(pass.stage, 'review')

      await writeSpec(ws, '002-fail', {
        tasks: tasksText(true),
        report: REPORT_FAIL,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const failDir = path.join(ws, 'context', 'spec', '002-fail')
      await writeFile(path.join(failDir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: await artifactsHash(failDir),
      }), 'utf8')
      const fail = (await service.get(ws, '002-fail')).snapshot
      assert.equal(fail.gates.g2.ready, false)
      assert.equal(fail.gates.g2.allPass, false)
      assert.ok(fail.gates.g2.blockers.some((b) => b.code === 'report-fail'))
      assert.ok(fail.gates.g2.blockers.some((b) => b.code === 'report-not-tested'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S3: отсутствующий и устаревший отчёт — g2.ready=false с причиной', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-missing', {
        tasks: tasksText(true),
        report: null,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const { writeFile } = await import('node:fs/promises')
      const missingDir = path.join(ws, 'context', 'spec', '001-missing')
      await writeFile(path.join(missingDir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: await artifactsHash(missingDir),
      }), 'utf8')
      const missing = (await service.get(ws, '001-missing')).snapshot
      assert.equal(missing.gates.g2.ready, false)
      assert.equal(missing.gates.g2.reportFresh, false)
      assert.ok(missing.gates.g2.blockers.some((b) => b.code === 'report-missing'))

      const staleAt = new Date().toISOString()
      await writeSpec(ws, '002-stale', {
        tasks: tasksText(true),
        report: REPORT_PASS,
        reportAge: 60_000,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', reportStaleAt: staleAt },
      })
      const staleDir = path.join(ws, 'context', 'spec', '002-stale')
      await writeFile(path.join(staleDir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', reportStaleAt: staleAt,
        approvalHash: await artifactsHash(staleDir),
      }), 'utf8')
      const stale = (await service.get(ws, '002-stale')).snapshot
      assert.equal(stale.gates.g2.ready, false)
      assert.equal(stale.gates.g2.reportFresh, false)
      assert.equal(stale.gates.g2.allPass, false)
      assert.ok(stale.gates.g2.blockers.some((b) => b.code === 'report-stale'))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
