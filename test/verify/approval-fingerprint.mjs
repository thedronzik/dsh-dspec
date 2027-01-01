/**
 * S2: единый отпечаток одобрения. Входят только объёмные артефакты и
 * проверочный контракт execution-plan.json; отметки задач, отчёт и журналы —
 * нет. status-reader и approval.js считают одинаково.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { approvalIsStale, artifactsHash } from '../../lib/approval.js'
import { createStatusService } from '../../lib/status-service.js'
import { REPORT_PASS, tasksText, writeSpec } from './status-fixtures.mjs'

export async function run({ test, tmp }) {
  const workspace = () => mkdtemp(path.join(tmp, 'ws-hash-'))
  const service = createStatusService({})

  await test('S2: отметки, Status, отчёт и журналы не меняют отпечаток; объём — меняет', async () => {
    const ws = await workspace()
    try {
      const dir = await writeSpec(ws, '001-hash', {
        tasks: tasksText(false),
        state: { stage: 'working', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      await writeFile(path.join(dir, 'execution-plan.json'), JSON.stringify({ version: 1, checks: [{ id: 'c1', command: 'node test' }] }), 'utf8')
      const base = await artifactsHash(dir)

      // Прогресс и служебные файлы отпечаток не меняют (объём тот же).
      const marked = tasksText(false)
        .replace('- [ ] T-002', '- [-] T-002')
        .replaceAll('- [ ]', '- [x]')
      await writeFile(path.join(dir, 'tasks.md'), marked, 'utf8')
      await writeFile(path.join(dir, 'verification-report.md'), REPORT_PASS, 'utf8')
      await writeFile(path.join(dir, 'journal-check.log'), 'ok\n', 'utf8')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(path.join(ws, '.dspec', 'check-logs', '001-hash'), { recursive: true })
      await writeFile(path.join(ws, '.dspec', 'check-logs', '001-hash', 'c1.log'), 'pass\n', 'utf8')
      const spec = await import('node:fs/promises').then((fs) => fs.readFile(path.join(dir, 'functional-spec.md'), 'utf8'))
      await writeFile(path.join(dir, 'functional-spec.md'), spec.replace('- **Status:** Draft', '- **Status:** In progress'), 'utf8')
      assert.equal(await artifactsHash(dir), base, 'прогресс/отчёт/журнал/Status изменили отпечаток')

      // Правка объёма отпечаток меняет.
      await writeFile(path.join(dir, 'tasks.md'), `${marked}- [x] T-003 — новая задача [Agent: coder]\n`, 'utf8')
      const changed = await artifactsHash(dir)
      assert.notEqual(changed, base, 'новый объём не изменил отпечаток')

      // status-reader и approval.js используют один и тот же хеш.
      await writeFile(path.join(dir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: changed,
      }), 'utf8')
      assert.equal(await approvalIsStale(dir, { stage: 'review', approvalHash: changed }), false)
      const snap = (await service.get(ws, '001-hash')).snapshot
      assert.equal(snap.stage, 'review')
      assert.equal(snap.blockers.some((b) => b.code === 'approval-stale'), false)
      assert.equal(snap.gates.g2.ready, true)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
