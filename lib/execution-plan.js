/**
 * Исполняемый план спеки `execution-plan.json`: слайсы, контекст и проверки.
 *
 * Проверочный контракт (ID, команды, cwd, входы, зависимости, привязка к AC)
 * входит в отпечаток Г1; навигационные подсказки контекста — нет. Отсутствие
 * файла у старых спек допустимо: новый файл не становится новым гейтом.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { stableJson } from './project-map.js'

export const EXECUTION_PLAN_FILE = 'execution-plan.json'
export const EXECUTION_PLAN_VERSION = 1

function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : []
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Проверить элемент контекста. */
function elementProblems(element, where, workspace, problems) {
  if (!isObject(element)) {
    problems.push(`${where}: элемент контекста должен быть объектом`)
    return
  }
  if (typeof element.path !== 'string' || element.path.trim() === '') problems.push(`${where}: нет path`)
  else if (path.isAbsolute(element.path)) problems.push(`${where}: path должен быть относительным`)
  else if (element.path.split(/[\\/]/u).includes('..')) problems.push(`${where}: path выходит за workspace`)
  if (typeof element.reason !== 'string' || element.reason.trim() === '') problems.push(`${where}: нет reason`)
  if (!Array.isArray(element.refs) || strings(element.refs).length === 0) problems.push(`${where}: нет refs`)
  if (element.symbol !== undefined && (typeof element.symbol !== 'string' || element.symbol.trim() === '')) problems.push(`${where}: пустой symbol`)
  if (element.range !== undefined) {
    if (!Array.isArray(element.range) || element.range.length !== 2
      || !Number.isInteger(element.range[0]) || !Number.isInteger(element.range[1])
      || element.range[0] < 1 || element.range[1] < element.range[0]) {
      problems.push(`${where}: range должен быть [from,to] с 1 <= from <= to`)
    }
  }
  if (element.symbol !== undefined && element.range !== undefined) problems.push(`${where}: укажите symbol или range, не оба`)
}

/** Граф проверок без циклов. */
export function checkCycle(checks) {
  const byId = new Map(checks.map((check) => [check.id, check]))
  const state = new Map()
  const stack = []
  const visit = (id) => {
    const mark = state.get(id)
    if (mark === 'done') return ''
    if (mark === 'visiting') return [...stack.slice(stack.indexOf(id)), id].join(' → ')
    state.set(id, 'visiting')
    stack.push(id)
    for (const dep of checks.find((item) => item.id === id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue
      const cycle = visit(dep)
      if (cycle !== '') return cycle
    }
    stack.pop()
    state.set(id, 'done')
    return ''
  }
  for (const check of checks) {
    const cycle = visit(check.id)
    if (cycle !== '') return cycle
  }
  return ''
}

/** Прочитать и проверить execution-plan.json. */
export function readExecutionPlan(specDir, specText = '') {
  const file = path.join(specDir, EXECUTION_PLAN_FILE)
  if (!existsSync(file)) return { exists: false, ok: true, problems: [], plan: null, path: file }
  let plan
  try {
    plan = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    return { exists: true, ok: false, problems: [`execution-plan.json не читается: ${error instanceof Error ? error.message : String(error)}`], plan: null, path: file }
  }
  const result = validateExecutionPlan(plan, specText)
  return { exists: true, ok: result.problems.length === 0, problems: result.problems, plan, path: file }
}

/** Валидация схемы, ссылок FR/AC и DAG. */
export function validateExecutionPlan(plan, specText = '') {
  const problems = []
  if (!isObject(plan)) return { problems: ['execution-plan.json: ожидается объект'] }
  if (plan.version !== EXECUTION_PLAN_VERSION) problems.push(`execution-plan.json: version должен быть ${EXECUTION_PLAN_VERSION}`)
  if (plan.slices !== undefined && !Array.isArray(plan.slices)) problems.push('execution-plan.json: slices должен быть массивом')
  if (plan.context !== undefined && !Array.isArray(plan.context)) problems.push('execution-plan.json: context должен быть массивом')
  if (plan.checks !== undefined && !Array.isArray(plan.checks)) problems.push('execution-plan.json: checks должен быть массивом')
  const knownRefs = new Set([...String(specText ?? '').matchAll(/\b(?:FR|AC)-\d+\b/gu)].map((match) => match[0]))
  const checkRefs = []
  const addRefs = (refs, where) => {
    for (const ref of strings(refs)) {
      if (!/^(?:FR|AC)-\d+$/u.test(ref)) problems.push(`${where}: ссылка «${ref}» не FR/AC`)
      else if (specText !== '' && !knownRefs.has(ref)) problems.push(`${where}: ${ref} не найден в functional-spec.md`)
      if (where.startsWith('checks')) checkRefs.push(ref)
    }
  }
  const sliceIds = new Set()
  for (const [index, slice] of (Array.isArray(plan.slices) ? plan.slices : []).entries()) {
    const where = `slices[${index}]`
    if (!isObject(slice)) {
      problems.push(`${where}: ожидается объект`)
      continue
    }
    if (typeof slice.id !== 'string' || slice.id.trim() === '') problems.push(`${where}: нет id`)
    else if (sliceIds.has(slice.id)) problems.push(`${where}: id «${slice.id}» повторяется`)
    else sliceIds.add(slice.id)
    for (const [ci, element] of (Array.isArray(slice.context) ? slice.context : []).entries()) {
      elementProblems(element, `${where}.context[${ci}]`, '', problems)
      for (const ref of strings(element?.refs)) {
        if (!/^(?:FR|AC)-\d+$/u.test(ref)) problems.push(`${where}.context[${ci}]: ссылка «${ref}» не FR/AC`)
        else if (specText !== '' && !knownRefs.has(ref)) problems.push(`${where}.context[${ci}]: ${ref} не найден в functional-spec.md`)
      }
    }
  }
  for (const [index, element] of (Array.isArray(plan.context) ? plan.context : []).entries()) {
    elementProblems(element, `context[${index}]`, '', problems)
  }
  const ids = new Set()
  const checks = []
  for (const [index, check] of (Array.isArray(plan.checks) ? plan.checks : []).entries()) {
    const where = `checks[${index}]`
    if (!isObject(check)) {
      problems.push(`${where}: ожидается объект`)
      continue
    }
    if (typeof check.id !== 'string' || check.id.trim() === '') problems.push(`${where}: нет id`)
    else if (ids.has(check.id)) problems.push(`${where}: id «${check.id}» повторяется`)
    else ids.add(check.id)
    if (typeof check.command !== 'string' || check.command.trim() === '') problems.push(`${where}: нет command`)
    if (typeof check.cwd !== 'string' || check.cwd.trim() === '') problems.push(`${where}: нет cwd`)
    else if (path.isAbsolute(check.cwd) || check.cwd.split(/[\\/]/u).includes('..')) problems.push(`${where}: cwd выходит за workspace`)
    if (!Array.isArray(check.inputs) || check.inputs.length === 0) problems.push(`${where}: нужен непустой inputs`)
    for (const input of strings(check.inputs)) {
      if (path.isAbsolute(input) || input.split(/[\\/]/u).includes('..')) problems.push(`${where}: вход «${input}» выходит за workspace`)
    }
    if (!Array.isArray(check.dependsOn)) problems.push(`${where}: dependsOn должен быть массивом`)
    for (const dep of strings(check.dependsOn)) {
      if (!ids.has(dep)) {
        // зависимости могут идти в любом порядке массива — проверим после сбора
      }
    }
    if (!Array.isArray(check.refs) || strings(check.refs).length === 0) problems.push(`${where}: нет refs`)
    addRefs(check.refs, where)
    if (check.parallelSafe !== undefined && typeof check.parallelSafe !== 'boolean') problems.push(`${where}: parallelSafe должен быть boolean`)
    checks.push({ id: check.id, dependsOn: strings(check.dependsOn) })
  }
  for (const [index, check] of (Array.isArray(plan.checks) ? plan.checks : []).entries()) {
    for (const dep of strings(check?.dependsOn)) {
      if (!ids.has(dep)) problems.push(`checks[${index}]: зависимость «${dep}» не найдена`)
    }
  }
  const cycle = checkCycle(checks)
  if (cycle !== '') problems.push(`execution-plan.json: цикл проверок ${cycle}`)
  return { problems }
}

/** Нормализованный проверочный контракт: только то, что входит в Г1. */
export function checkContractOf(plan) {
  if (!isObject(plan) || !Array.isArray(plan.checks)) return []
  return plan.checks
    .filter((check) => isObject(check) && typeof check.id === 'string')
    .map((check) => ({
      id: check.id,
      command: String(check.command ?? ''),
      cwd: String(check.cwd ?? ''),
      inputs: strings(check.inputs).sort(),
      dependsOn: strings(check.dependsOn).sort(),
      refs: strings(check.refs).sort(),
      parallelSafe: check.parallelSafe === true,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** Digest проверочного контракта; пустая строка — проверок нет/файла нет. */
export function checkContractHash(plan) {
  const contract = checkContractOf(plan)
  if (contract.length === 0) return ''
  return createHash('sha256').update(stableJson(contract)).digest('hex').slice(0, 16)
}

/** Элементы контекста плана: общие и по слайсам. */
export function contextElementsOf(plan) {
  if (!isObject(plan)) return []
  const out = []
  if (Array.isArray(plan.context)) out.push(...plan.context.filter(isObject))
  for (const slice of Array.isArray(plan.slices) ? plan.slices : []) {
    if (Array.isArray(slice?.context)) out.push(...slice.context.filter(isObject))
  }
  return out
}

/** ID проверок плана в порядке файла. */
export function planCheckIds(plan) {
  return Array.isArray(plan?.checks) ? plan.checks.filter(isObject).map((check) => check.id).filter((id) => typeof id === 'string') : []
}
