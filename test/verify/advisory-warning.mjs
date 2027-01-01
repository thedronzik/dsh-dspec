/**
 * S1 recheck: предупреждение о PROJECT.md — advisory, а не блокер гейта.
 * Реальный вопрос/FAIL/stale остаются блокирующими и не маскируются warning.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { AUTO_ACTIONS } from '../../lib/status-contract.js'
import { createStatusService } from '../../lib/status-service.js'
import { REPORT_FAIL, specText, tasksText, writeSpec } from './status-fixtures.mjs'

async function projectBehind(ws) {
  const now = Date.now()
  const old = new Date(now - 60_000)
  const project = path.join(ws, 'PROJECT.md')
  await writeFile(project, '# PROJECT\n', 'utf8')
  await utimes(project, old, old)
  const manifest = path.join(ws, 'package.json')
  await writeFile(manifest, '{"name":"demo"}\n', 'utf8')
  await utimes(manifest, new Date(now), new Date(now))
}

export async function run({ test, tmp }) {
  const service = createStatusService({})
  const workspace = () => mkdtemp(path.join(tmp, 'ws-advisory-'))

  await test('S1: project-behind — warning с autoAction, g1.ready=true', async () => {
    const ws = await workspace()
    try {
      await projectBehind(ws)
      await writeSpec(ws, '001-ready', { tasks: tasksText() })
      const snap = (await service.get(ws, '001-ready')).snapshot
      assert.equal(snap.stage, 'ready')
      assert.equal(snap.gates.g1.ready, true)
      assert.deepEqual(snap.gates.g1.blockers, [])
      assert.deepEqual(snap.openQuestions, [])
      assert.equal(snap.blockers.some((item) => item.code.startsWith('project-')), false)
      const warning = snap.warnings.find((item) => item.code === 'project-behind')
      assert.ok(warning, 'нет project-behind')
      assert.equal(warning.blocking, false)
      assert.equal(warning.severity, 'warning')
      assert.deepEqual(warning.autoAction, AUTO_ACTIONS['project-refresh'])
      assert.equal(warning.autoAction.command, '/dspec project refresh')
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S1: реальный вопрос рядом с warning держит g1, warning не маскирует', async () => {
    const ws = await workspace()
    try {
      await projectBehind(ws)
      await writeSpec(ws, '001-question', {
        tasks: tasksText(),
        spec: specText({ extra: '[NEEDS CLARIFICATION: какой лимит]' }),
      })
      const snap = (await service.get(ws, '001-question')).snapshot
      assert.equal(snap.gates.g1.ready, false)
      assert.equal(snap.openQuestions.some((item) => item.source === 'needs-clarification'), true)
      assert.equal(snap.blockers.some((item) => item.code === 'open-question'), true)
      assert.equal(snap.warnings.some((item) => item.code === 'project-behind'), true)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S1: FAIL/NOT TESTED рядом с warning держат g2', async () => {
    const ws = await workspace()
    try {
      await projectBehind(ws)
      await writeSpec(ws, '001-fail', {
        tasks: tasksText(true),
        report: REPORT_FAIL,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const snap = (await service.get(ws, '001-fail')).snapshot
      assert.equal(snap.gates.g2.ready, false)
      assert.equal(snap.gates.g2.allPass, false)
      assert.equal(snap.blockers.some((item) => item.code === 'report-fail'), true)
      assert.equal(snap.blockers.some((item) => item.code === 'report-not-tested'), true)
      assert.equal(snap.warnings.some((item) => item.code === 'project-behind'), true)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  await test('S1: у нечитаемого и отсутствующего PROJECT.md нет autoAction', async () => {
    const ws = await workspace()
    try {
      await writeSpec(ws, '001-missing', { tasks: tasksText() })
      const missing = (await service.get(ws, '001-missing')).snapshot
      const warnMissing = missing.warnings.find((item) => item.code === 'project-missing')
      assert.ok(warnMissing)
      assert.equal(warnMissing.autoAction, null)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
