/**
 * Общие фикстуры и проверка формы для наборов контракта dspecStatus.
 * Файл не является набором тестов: в test/verify/self.mjs исключён из набора
 * (как panel-stub.mjs), run здесь нет.
 */

import assert from 'node:assert/strict'
import { mkdir, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  CAPABILITIES, CONTRACT_VERSION, ISSUE_CATEGORIES, QUESTION_SOURCES,
} from '../../lib/status-contract.js'

export const SPECS_DIR = 'context/spec'
export const REPORT_PASS = '# Verification Report\n\n| FR | AC | Проверка | Доказательство | Статус |\n|---|---|---|---|---|\n| FR-001 | AC-001 | тест | `node test` → OK | PASS |\n'
export const REPORT_FAIL = '# Verification Report\n\n| FR | AC | Проверка | Доказательство | Статус |\n|---|---|---|---|---|\n| FR-001 | AC-001 | тест | `node test` → exit 1 | FAIL |\n| FR-002 | AC-002 | глазами | — | NOT TESTED |\n'

/** Шапка функциональной спеки с одним FR и AC. */
export function specText({ status = 'Draft', extra = '' } = {}) {
  return [
    '# Functional Specification: Демо', '', '- **Topic:** Демо-тема', `- **Status:** ${status}`, '',
    '### FR-001 — Требование', '- [ ] AC-001 — When шаг, then результат.', extra, '',
  ].join('\n')
}

/** tasks.md: обязательный слайс с FR и открытая задача (либо все закрыты). */
export function tasksText(done = false) {
  const mark = done ? 'x' : ' '
  const tail = done ? '' : '\n- [ ] T-002 — работа [Agent: coder]\n'
  return `- [${mark}] **Slice 1: работа [FR-001]**\n  - [${mark}] T-001 — тест [Agent: reviewer]\n${tail}`
}

/** tasks.md с открытыми задачами: явная review-стадия была бы противоречием. */
export const TASKS_DRAFT = tasksText(false)

/**
 * Стадия draft: файл спеки без формы When/then даёт провал checkSpec.
 * Иначе полный корректный план без отчёта по правилам dspec — ready.
 */
export function draftSpec() {
  return specText().replace('When шаг, then результат.', 'без формы критерия.')
}

/** Записать спеку в каталог и вернуть её путь. */
export async function writeSpec(workspace, dir, { spec, tasks, tech = true, report = null, state = null, reportAge = null } = {}) {
  const specDir = path.join(workspace, SPECS_DIR, dir)
  await mkdir(specDir, { recursive: true })
  if (spec !== null) await writeFile(path.join(specDir, 'functional-spec.md'), spec ?? specText(), 'utf8')
  if (tasks !== null) await writeFile(path.join(specDir, 'tasks.md'), tasks ?? tasksText(), 'utf8')
  if (tech === true && tasks !== null) await writeFile(path.join(specDir, 'technical-considerations.md'), '# tech\n', 'utf8')
  if (report !== null) await writeFile(path.join(specDir, 'verification-report.md'), report, 'utf8')
  if (state !== null) {
    await writeFile(path.join(specDir, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state), 'utf8')
  }
  if (reportAge !== null && report !== null) {
    const old = new Date(Date.now() - reportAge)
    await utimes(path.join(specDir, 'verification-report.md'), old, old)
  }
  return specDir
}

/** Field-level проверка обязательных полей снимка (AC-012, AC-007). */
export function assertShape(snapshot) {
  for (const key of [
    'contractVersion', 'capabilities', 'id', 'dir', 'slug', 'topic', 'stage', 'nextStep',
    'nextCommand', 'nextText', 'gates', 'accepted', 'report', 'checks', 'progress', 'size', 'openQuestions',
    'blockers', 'warnings', 'diagnostics',
  ]) {
    assert.ok(key in snapshot, `снимок: нет поля ${key}`)
    assert.notEqual(snapshot[key], undefined, `снимок: поле ${key} undefined`)
  }
  assert.equal(snapshot.contractVersion, CONTRACT_VERSION)
  assert.deepEqual(snapshot.capabilities, [...CAPABILITIES])
  for (const key of ['report', 'checks', 'progress', 'size']) assert.equal(typeof snapshot[key], 'object', key)
  for (const key of ['gates', 'report', 'checks', 'progress', 'size']) {
    for (const [name, value] of Object.entries(snapshot[key])) assert.notEqual(value, undefined, `${key}.${name} undefined`)
  }
  for (const gate of ['g1', 'g2']) {
    assert.equal(typeof snapshot.gates[gate], 'object', `gates.${gate}`)
    assert.equal(typeof snapshot.gates[gate].ready, 'boolean', `gates.${gate}.ready`)
    assert.ok(Array.isArray(snapshot.gates[gate].blockers), `gates.${gate}.blockers`)
  }
  assert.equal(typeof snapshot.accepted, 'boolean')
  for (const key of ['openQuestions', 'blockers', 'warnings', 'diagnostics']) {
    assert.ok(Array.isArray(snapshot[key]), `${key} — массив`)
  }
  for (const issue of [...snapshot.blockers, ...snapshot.warnings, ...snapshot.diagnostics]) {
    for (const field of ['code', 'category', 'severity', 'blocking', 'message', 'questionId', 'artifact', 'line', 'ac', 'autoAction']) {
      assert.ok(field in issue, `Issue без поля ${field}: ${JSON.stringify(issue)}`)
      assert.notEqual(issue[field], undefined)
    }
    assert.ok(ISSUE_CATEGORIES.includes(issue.category), `категория ${issue.category}`)
    assert.equal(typeof issue.blocking, 'boolean')
  }
  for (const q of snapshot.openQuestions) {
    for (const field of ['id', 'text', 'source', 'blocking', 'state', 'artifact', 'line']) {
      assert.ok(field in q, `Question без поля ${field}`)
      assert.notEqual(q[field], undefined)
    }
    assert.ok(QUESTION_SOURCES.includes(q.source))
    assert.ok(q.state === 'open' || q.state === 'resolved')
  }
  // Контракт — обычный JSON без цикла: сериализуется целиком.
  const json = JSON.stringify(snapshot)
  assert.deepEqual(JSON.parse(json), snapshot)
}
