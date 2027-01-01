/**
 * DAG проверочного контракта: слои, выбор узлов с зависимостями, ключ
 * успешного кеша и сбор хешей входов. Чистые функции без DSH и модели.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { listProjectFiles, stableJson } from './project-map.js'
import { checkContractOf, validateExecutionPlan } from './execution-plan.js'

/** Слои DAG: каждый слой зависит только от предыдущих. Цикл — ошибка. */
export function contractLayers(contract) {
  const nodes = Array.isArray(contract) ? contract : []
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const done = new Set()
  const layers = []
  while (done.size < byId.size) {
    const layer = []
    for (const node of nodes) {
      if (done.has(node.id)) continue
      if ((node.dependsOn ?? []).every((dep) => done.has(dep) || !byId.has(dep))) layer.push(node.id)
    }
    if (layer.length === 0) {
      const rest = nodes.filter((node) => !done.has(node.id)).map((node) => node.id)
      return { ok: false, layers: [], problems: [`цикл проверок: ${rest.join(', ')}`] }
    }
    for (const id of layer) done.add(id)
    layers.push(layer)
  }
  return { ok: true, layers, problems: [] }
}

/**
 * Выбрать запрошенные проверки и их зависимости. Пустой список id — весь
 * контракт. Неизвестный id — ошибка до запуска.
 */
export function selectChecks(planOrContract, ids) {
  const contract = Array.isArray(planOrContract) ? planOrContract : checkContractOf(planOrContract)
  const byId = new Map(contract.map((node) => [node.id, node]))
  const requested = Array.isArray(ids) && ids.length > 0 ? ids : [...byId.keys()]
  const unknown = requested.filter((id) => typeof id !== 'string' || !byId.has(id))
  if (unknown.length > 0) return { ok: false, problems: [`неизвестные проверки: ${unknown.map(String).join(', ')}`], contract: [] }
  const selected = new Set()
  const add = (id) => {
    if (selected.has(id)) return
    selected.add(id)
    for (const dep of byId.get(id)?.dependsOn ?? []) if (byId.has(dep)) add(dep)
  }
  for (const id of requested) add(id)
  const result = contract.filter((node) => selected.has(node.id))
  const layers = contractLayers(result)
  if (!layers.ok) return { ok: false, problems: layers.problems, contract: [] }
  return { ok: true, problems: [], contract: result, layers: layers.layers }
}

/** Проверить план целиком перед запуском проверок. */
export function validateForChecks(plan, specText = '') {
  const problems = validateExecutionPlan(plan, specText).problems
  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, problems: [] }
}

function patternToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '§')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]')
    .replace(/§/gu, '.*')
  return new RegExp(`^${escaped}$`, 'u')
}

/** Файлы, подходящие под шаблоны входов (пути относительно workspace). */
export function inputFiles(workspace, patterns, knownFiles = undefined) {
  const all = knownFiles ?? listProjectFiles(workspace)
  const matched = new Set()
  for (const raw of Array.isArray(patterns) ? patterns : []) {
    const pattern = String(raw).replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/$/u, '')
    if (pattern === '') continue
    if (pattern.endsWith('/**')) {
      const prefix = pattern.slice(0, -3)
      for (const file of all) if (file.startsWith(`${prefix}/`)) matched.add(file)
      continue
    }
    if (!/[*?]/u.test(pattern)) {
      const absolute = path.resolve(workspace, pattern)
      if (!existsSync(absolute)) continue
      try {
        if (statSync(absolute).isDirectory()) {
          for (const file of all) if (file.startsWith(`${pattern}/`)) matched.add(file)
        } else {
          matched.add(pattern)
        }
      } catch {
        // нечитаемый путь не добавляем
      }
      continue
    }
    const regex = patternToRegExp(pattern)
    for (const file of all) if (regex.test(file)) matched.add(file)
  }
  return [...matched].sort()
}

/** Хеши входных файлов; отсутствие шаблона — тоже часть ключа. */
export function inputHashes(workspace, patterns, knownFiles = undefined) {
  const files = inputFiles(workspace, patterns, knownFiles)
  const hashes = {}
  for (const rel of files) {
    try {
      hashes[rel] = createHash('sha256').update(readFileSync(path.resolve(workspace, rel))).digest('hex')
    } catch {
      hashes[rel] = 'unreadable'
    }
  }
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    const normalized = String(pattern).replace(/\\/gu, '/').replace(/^\.\//u, '')
    if (!Object.keys(hashes).some((file) => file === normalized || file.startsWith(`${normalized.replace(/\/$/u, '')}/`))) {
      // Шаблон без совпадений фиксируем отдельно, чтобы появление файла меняло ключ.
      hashes[`missing:${normalized}`] = 'none'
    }
  }
  return hashes
}

/** Ключ успешного результата проверки. */
export function buildCheckKey({
  node,
  platform = process.platform,
  arch = process.arch,
  runtime = process.version,
  inputs = {},
  dependencies = {},
} = {}) {
  const material = {
    command: String(node?.command ?? ''),
    cwd: String(node?.cwd ?? ''),
    platform,
    arch,
    runtime,
    inputs,
    dependencies,
  }
  return createHash('sha256').update(stableJson(material)).digest('hex').slice(0, 24)
}

function inputMatches(pattern, file) {
  const normalized = String(pattern ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/$/u, '')
  const target = String(file ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '')
  if (normalized === '' || target === '') return false
  if (normalized.endsWith('/**')) return target.startsWith(`${normalized.slice(0, -3)}/`)
  if (!/[*?]/u.test(normalized)) return target === normalized || target.startsWith(`${normalized}/`)
  return patternToRegExp(normalized).test(target)
}

/**
 * Выбрать проверки, затронутые изменёнными файлами, и их зависимые.
 * Неопределённый набор (пустой changedFiles) — fail closed: полный контракт.
 */
export function affectedChecks(planOrContract, changedFiles = []) {
  const contract = Array.isArray(planOrContract) ? planOrContract : checkContractOf(planOrContract)
  const changed = (Array.isArray(changedFiles) ? changedFiles : []).map(String).filter((item) => item !== '')
  if (changed.length === 0) return contract.map((node) => node.id)
  const selected = new Set()
  for (const node of contract) {
    if ((node.inputs ?? []).some((pattern) => changed.some((file) => inputMatches(pattern, file)))) selected.add(node.id)
  }
  let grew = true
  while (grew) {
    grew = false
    for (const node of contract) {
      if (selected.has(node.id)) continue
      if ((node.dependsOn ?? []).some((dep) => selected.has(dep))) {
        selected.add(node.id)
        grew = true
      }
    }
  }
  return contract.filter((node) => selected.has(node.id)).map((node) => node.id)
}
