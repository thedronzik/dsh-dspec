/**
 * S4: повреждённая исходная сессия → /dspec continue в новом чистом чате →
 * /dspec accept. Старый журнал/сессия не переписываются; приёмка пишет
 * состояние в новую сессию, статус остаётся done без блокирующего approval-stale.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply, DEFAULTS } from '../../lib/index.js'
import { artifactsHash } from '../../lib/approval.js'
import { createStatusService } from '../../lib/status-service.js'
import { readSpecState } from '../../lib/spec-state.js'
import { REPORT_PASS, tasksText, writeSpec } from './status-fixtures.mjs'

function makeHost() {
  let handler
  const ctx = {
    get: () => undefined,
    effect: () => () => {},
    on: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
    commands: { register: (definition) => { handler = definition.handler } },
  }
  apply(ctx, {})
  const agent = (dir, id) => ({
    session: {
      header: { id, cwd: dir },
      snapshotEvents: () => { throw new Error('журнал повреждён и не должен читаться') },
    },
    followup: async () => true,
  })
  return {
    run: (dir, id, rawInput) => handler({ rawInput, agent: agent(dir, id) }),
  }
}

export async function run({ test }) {
  await test('S4: continue в новом чистом чате после повреждённой сессии, затем accept', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dspec-continue-accept-'))
    try {
      const specDir = await writeSpec(dir, '001-demo', {
        tasks: tasksText(true),
        report: REPORT_PASS,
        state: { stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z' },
      })
      const hash = await artifactsHash(specDir)
      await writeFile(path.join(specDir, 'state.json'), JSON.stringify({
        stage: 'review', approvedAt: '2026-12-06T09:00:00.000Z', approvalHash: hash,
      }), 'utf8')
      // Исходная сессия повреждена: её журнал не читается, файл состояния битый.
      await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
      const oldSession = path.join(dir, '.dspec', 'sessions', 'old-sess.json')
      const broken = '{не json'
      await writeFile(oldSession, broken, 'utf8')

      const host = makeHost()
      const continued = await host.run(dir, 'new-sess', 'continue 001-demo')
      assert.equal(continued.kind, 'success', continued.text)
      assert.match(continued.text, /Продолжаем: 001-demo/)
      assert.equal(await readFile(oldSession, 'utf8'), broken, 'старая сессия не переписана')
      assert.equal((await readSpecState(specDir)).stage, 'review', 'continue не меняет стадию')

      const accepted = await host.run(dir, 'new-sess', 'accept')
      assert.equal(accepted.kind, 'success', accepted.text)
      assert.match(accepted.text, /Спека закрыта/)
      const saved = await readSpecState(specDir)
      assert.equal(saved.stage, 'done')
      assert.equal(typeof saved.acceptedAt, 'string')
      assert.ok(saved.acceptedAt.length > 0)
      assert.equal(await readFile(oldSession, 'utf8'), broken, 'accept не трогает старую сессию')

      const snap = (await createStatusService({}).get(dir, '001-demo')).snapshot
      assert.equal(snap.stage, 'done')
      assert.equal(snap.accepted, true)
      assert.deepEqual(snap.blockers, [])
      assert.equal(snap.blockers.some((b) => b.code === 'approval-stale'), false)
      assert.equal((await readSpecState(specDir)).stage, 'done')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
