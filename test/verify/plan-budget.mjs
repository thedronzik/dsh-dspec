/** S5 recheck: бюджеты AC/слайсов/задач, дубли текста AC и размер в снимке. */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'

import { countAcceptance, planSizeOf, PLAN_BUDGETS } from '../../lib/plan-budget.js'
import { checkSpec } from '../../lib/checks.js'
import { createStatusService } from '../../lib/status-service.js'
import { specText, tasksText, writeSpec } from './status-fixtures.mjs'

function specWith(count) {
  const lines = ['# Functional Specification: Демо', '', '### FR-001 — Требование']
  for (let index = 1; index <= count; index += 1) {
    lines.push(`- [ ] AC-${String(index).padStart(3, '0')} — When шаг ${index}, then результат ${index}.`)
  }
  return lines.join('\n')
}

export async function run({ test, tmp }) {
  await test('S5: дубль текста AC отклоняется, даже если номера разные', () => {
    const text = `${specWith(2)}\n- [ ] AC-003 — When шаг 1, then результат 1.\n`
    const result = checkSpec(text)
    assert.equal(result.ok, false)
    assert.ok(result.problems.some((problem) => /дублирует текст/u.test(problem)), result.problems.join('; '))
  })

  await test('S5: quick/full бюджеты и четыре Spend-подобные фичи дают целевые размеры', () => {
    assert.deepEqual(PLAN_BUDGETS.quick, { acMin: 3, acMax: 5, slicesMax: 2, tasksMax: 4 })
    assert.deepEqual(PLAN_BUDGETS.full, { acMin: 6, acMax: 8, slicesMax: 2, tasksMax: 7 })
    const fullTasks = '- [ ] **Slice 1: a [FR-001]**\n  - [ ] T-001 — a [Agent: coder]\n'
      + '- [ ] **Slice 2: b [FR-001]**\n  - [ ] T-002 — b [Agent: coder]\n'
    const one = planSizeOf({ specText: specWith(7), tasksText: fullTasks, depth: 'full' })
    assert.equal(one.ac, 7)
    assert.equal(one.slices, 2)
    assert.equal(one.tasks, 2)
    assert.equal(one.warnings.includes('дубль текста'), false)
    const over = planSizeOf({ specText: specWith(9), tasksText: fullTasks, depth: 'full' })
    assert.ok(over.warnings.some((warning) => /AC 9 > 8/u.test(warning)))
    const quick = planSizeOf({ specText: specWith(3), tasksText: fullTasks, depth: 'quick' })
    assert.ok(quick.warnings.some((warning) => /слайсов 2 > 2/u.test(warning)) === false)
    assert.equal(countAcceptance(`${specWith(2)}\n- [ ] AC-003 — When шаг 2, then результат 2.`).duplicates.length, 1)
  })

  await test('S5: снимок публикует size, превышение — предупреждение, не блокер', async () => {
    const ws = await mkdtemp(path.join(tmp, 'dspec-plan-budget-'))
    try {
      await writeSpec(ws, '001-size', { spec: specText(), tasks: tasksText() })
      const snap = (await createStatusService({}).get(ws, '001-size')).snapshot
      assert.equal(snap.size.ac, 1)
      assert.equal(snap.size.tasks, 2)
      assert.equal(snap.gates.g1.ready, true)
      assert.ok(snap.warnings.some((item) => item.code === 'plan-over-budget' && item.blocking === false))
      assert.equal(snap.blockers.some((item) => item.code === 'plan-over-budget'), false)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
}
