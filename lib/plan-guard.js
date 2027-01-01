/**
 * Жёсткая граница записи на стадиях dspec.
 *
 * DSH проверяет guard до выполнения инструмента. Пока спека не в `working`,
 * модель может менять только именованные артефакты планирования; код, тесты,
 * конфиги и документация проекта закрыты. Стадия берётся вычисленная
 * (`deriveStage`), поэтому `review` закрыт даже при сохранённом `working`.
 * Shell и субагенты в планировании закрыты целиком. Явный
 * `/dspec project refresh` получает ограниченное по времени право только на
 * PROJECT.md; `/dspec opinion` — ход только на чтение; внутренние проверки
 * получают узкий grant на shell.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { sessionStatePath } from './spec-state.js'
import { deriveStage, normalizeStage, STAGE_MIGRATION, STAGES } from './state.js'
import { projectFileRel } from './project.js'
import {
  checkGrantActive,
  clearAllGrants,
  projectRefreshGranted,
  readOnlyTurnActive,
} from './plan-grants.js'
import { consumeReviewPermit, isReviewerCall } from './review-ledger.js'

export {
  PROJECT_REFRESH_TTL_MS,
  clearProjectRefresh,
  clearReadOnlyTurn,
  grantCheckExecution,
  grantProjectRefresh,
  projectRefreshGranted,
  readOnlyTurnActive,
  setReadOnlyTurn,
} from './plan-grants.js'

/** Именованные артефакты, которые планировщик может писать сам. */
export const PLANNING_ARTIFACTS = Object.freeze([
  'functional-spec.md',
  'technical-considerations.md',
  'tasks.md',
  'execution-plan.json',
])

/** Документы контекста проекта; архитектуру пишет только плагин. */
export const PROJECT_CONTEXT_FILES = Object.freeze([
  'PROJECT.md',
  'context/architecture.md',
])

const FILE_TOOL_FIELDS = new Map([
  ['write', ['file_path', 'path']],
  ['edit', ['file_path', 'path']],
  ['write_file', ['file_path', 'path']],
  ['create_file', ['file_path', 'path']],
  ['edit_file', ['file_path', 'path']],
  ['delete_file', ['file_path', 'path']],
  ['move_file', ['file_path', 'path', 'to', 'destination']],
])

const SHELL_TOOLS = new Set([
  'bash', 'pwsh', 'shell', 'terminal', 'run_code', 'cua_run_code',
  'exec_command', 'execute_command', 'computer', 'computer_use',
])
const AGENT_TOOLS = new Set(['subagent', 'subagent_fork', 'send_message'])
const PATCH_TOOLS = new Set(['apply_patch'])
const PLANNING_STAGES = new Set(['draft', 'ready'])

function sessionIdOf(value) {
  const session = value?.session ?? value
  return String(session?.header?.id ?? session?.id ?? value?.id ?? '')
}

/** Идентификатор сессии агента в том же виде, в каком его хранит dspec. */
export function sessionIdOfAgent(agent) {
  return sessionIdOf(agent)
}

/** Сессия и её непосредственный родитель по заголовку DSH (для субагентов). */
function sessionChainOf(agent) {
  const header = agent?.session?.header
  const ids = [sessionIdOf(agent)]
  const parent = String(header?.parentSession ?? agent?.session?.parentSession ?? '')
  if (parent !== '' && !ids.includes(parent)) ids.push(parent)
  return ids.filter((id) => id !== '')
}

function workspaceOf(agent) {
  const header = agent?.session?.header
  for (const candidate of [header?.cwd, header?.workspace, header?.directory, process.cwd()]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return ''
}

function canonicalPath(target) {
  const resolved = path.resolve(target)
  try {
    return realpathSync.native(resolved)
  } catch {
    // Нового файла ещё нет: разрешаем существующего родителя.
  }
  const parent = path.dirname(resolved)
  const name = path.basename(resolved)
  try {
    return path.join(realpathSync.native(parent), name)
  } catch {
    return resolved
  }
}

function normalizedPath(target) {
  const resolved = canonicalPath(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithin(root, child) {
  const rel = path.relative(root, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function configFromDisk(workspace, config) {
  try {
    const parsed = JSON.parse(readFileSync(path.resolve(workspace, config.configFile ?? '.dspec/config.json'), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { ...config, ...parsed }
  } catch {
    // Локального конфига нет или он битый: работаем с настройками плагина.
  }
  return config
}

/** Известное сохранённое значение стадии: каноническое или legacy-миграция. */
function knownSavedStage(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  return STAGES.includes(value) || Object.hasOwn(STAGE_MIGRATION, value)
}

/**
 * Разрешить активную спеку по указателю сессии. Указатель отсутствует —
 * сессия вне dspec. Битый указатель, отсутствующий/битый state.json или
 * неизвестная стадия — fail-closed (`unknown`).
 * @returns {{ stage: string, specDir: string | null } | undefined}
 */
export function activeSpecSync(workspace, sessionId, config = {}) {
  if (workspace === '' || sessionId === '') return undefined
  const pointerFile = sessionStatePath(workspace, sessionId)
  if (!existsSync(pointerFile)) return undefined
  let pointer
  try {
    pointer = JSON.parse(readFileSync(pointerFile, 'utf8'))
  } catch {
    return { stage: 'unknown', specDir: null }
  }
  const spec = typeof pointer?.spec === 'string' ? pointer.spec.trim() : ''
  if (spec === '') return undefined

  const workspaceCanonical = canonicalPath(workspace)
  const specsRoot = canonicalPath(path.resolve(workspace, config.specsDir ?? 'context/spec'))
  const candidate = path.resolve(workspace, config.specsDir ?? 'context/spec', spec)
  if (!isWithin(workspaceCanonical, specsRoot) || !isWithin(specsRoot, candidate)) {
    return { stage: 'unknown', specDir: null }
  }
  let specDir
  try {
    specDir = realpathSync.native(candidate)
  } catch {
    return { stage: 'unknown', specDir: null }
  }
  if (!isWithin(specsRoot, specDir)) return { stage: 'unknown', specDir: null }
  let saved
  try {
    saved = JSON.parse(readFileSync(path.join(specDir, 'state.json'), 'utf8'))
  } catch {
    return { stage: 'unknown', specDir }
  }
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved) || !knownSavedStage(saved.stage)) {
    return { stage: 'unknown', specDir }
  }
  let derived
  try {
    derived = deriveStage(specDir, saved)
  } catch {
    return { stage: 'unknown', specDir }
  }
  const stage = STAGES.includes(derived) ? derived : normalizeStage(derived)
  if (!STAGES.includes(stage)) return { stage: 'unknown', specDir }
  return { stage, specDir }
}

/**
 * Активная спека с учётом родителя субагента: ребёнок наследует границу
 * родителя, даже если своего указателя у него нет.
 */
export function activeSpecForAgent(agent, workspace, config = {}) {
  for (const id of sessionChainOf(agent)) {
    const active = activeSpecSync(workspace, id, config)
    if (active !== undefined) return { ...active, ownerId: id }
  }
  return undefined
}

function stringsOf(value, out = []) {
  if (typeof value === 'string') {
    out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) stringsOf(item, out)
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) stringsOf(item, out)
  }
  return out
}

/** Пути из apply_patch: заголовки Add/Update/Delete File и Move to. */
function patchTargets(args) {
  const targets = []
  for (const text of stringsOf(args)) {
    for (const line of text.split(/\r?\n/u)) {
      const file = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/u.exec(line)
      const moved = /^\*\*\* Move to:\s*(.+?)\s*$/u.exec(line)
      if (file !== null) targets.push(file[1])
      else if (moved !== null) targets.push(moved[1])
    }
  }
  return [...new Set(targets)]
}

/** Целевые файлы известного пишущего инструмента; null — инструмент не файловый. */
export function targetsOfTool(name, args) {
  if (PATCH_TOOLS.has(name)) return patchTargets(args)
  const fields = FILE_TOOL_FIELDS.get(name)
  if (fields === undefined) return null
  const values = []
  for (const field of fields) {
    const value = args?.[field]
    if (typeof value === 'string' && value.trim() !== '') values.push(value.trim())
  }
  return [...new Set(values)]
}

function stageLabel(stage) {
  return stage === 'unknown' ? 'не определена' : stage
}

function restrictionMessage(tool, active, reason) {
  return `dspec: на стадии ${stageLabel(active.stage)} ${reason} (инструмент «${tool}»). `
    + 'Планировщик меняет только артефакты спеки; код и документация проекта открываются командой /dspec build.'
}

/**
 * Причина запрета или undefined. Чистое решение поверх синхронного снимка;
 * ошибки чтения не открывают запись.
 */
export function planGuardReason(exec, { config = {}, now = Date.now() } = {}) {
  const agent = exec?.agent
  const sessionId = sessionIdOf(agent)
  const workspace = workspaceOf(agent)
  if (sessionId === '' || workspace === '') return undefined
  const effective = configFromDisk(workspace, config)
  const active = activeSpecForAgent(agent, workspace, effective)
  if (active === undefined) return undefined

  const tool = String(exec?.name ?? exec?.definition?.name ?? '')
  if (readOnlyTurnActive(sessionId, now)) {
    if (SHELL_TOOLS.has(tool) || tool.startsWith('cua_') || tool.startsWith('computer')) {
      return restrictionMessage(tool, active, 'ход opinion не выполняет команды')
    }
    if (AGENT_TOOLS.has(tool) || tool.startsWith('subagent')) {
      return restrictionMessage(tool, active, 'ход opinion не поручает работу субагентам')
    }
    const targets = targetsOfTool(tool, exec?.arguments ?? {})
    if (targets !== null) {
      return `dspec: ход opinion только читает; файл «${targets[0] ?? '?'}» менять нельзя.`
    }
    return undefined
  }

  if (active.stage === 'working') {
    if (isReviewerCall(exec) && !consumeReviewPermit(active.specDir)) {
      return 'dspec: на фичу уже выделен один ревьюер; новый не запускается. '
        + 'Зафиксируй найденный дефект как FAIL проверки и исправляй без повторного ревью.'
    }
    return undefined
  }
  if (SHELL_TOOLS.has(tool) || tool.startsWith('cua_') || tool.startsWith('computer')) {
    if (checkGrantActive(sessionId, exec?.callId, now)) return undefined
    return restrictionMessage(tool, active, 'выполнение команд и запись через них закрыты')
  }
  if (AGENT_TOOLS.has(tool) || tool.startsWith('subagent')) {
    return restrictionMessage(tool, active, 'запуск и поручения субагентам закрыты')
  }

  const targets = targetsOfTool(tool, exec?.arguments ?? {})
  if (targets === null) return undefined
  if (targets.length === 0) {
    return `dspec: не удалось определить целевой файл инструмента «${tool}»; запись на стадии ${stageLabel(active.stage)} запрещена.`
  }

  const allowed = []
  if (PLANNING_STAGES.has(active.stage) && active.specDir !== null) {
    for (const name of PLANNING_ARTIFACTS) allowed.push(path.join(active.specDir, name))
  }
  if (projectRefreshGranted(sessionId, now)) {
    allowed.push(path.resolve(workspace, projectFileRel(workspace, effective)))
  }
  const allowedSet = new Set(allowed.map(normalizedPath))
  const denied = targets.filter((target) => {
    const absolute = path.isAbsolute(target) ? target : path.resolve(workspace, target)
    return !allowedSet.has(normalizedPath(absolute))
  })
  if (denied.length === 0) return undefined
  return restrictionMessage(tool, active, `файл «${denied[0]}» менять нельзя`)
}

/**
 * Подключить guard и очистку временных прав к жизненному циклу плагина.
 * Минимальные хосты без tools/on просто пропускают регистрацию.
 */
export function registerPlanGuard(ctx, config) {
  const install = (scope) => {
    if (typeof scope?.tools?.guard !== 'function') return
    scope.tools.guard((exec) => planGuardReason(exec, { config }))
  }
  if (typeof ctx?.inject === 'function') ctx.inject(['tools'], install)
  else if (typeof ctx?.tools?.guard === 'function') install(ctx)

  if (typeof ctx?.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return
      const id = session?.header?.id ?? session?.id ?? ''
      if (id !== '') clearAllGrants(String(id))
    })
    ctx.on('session/disposed', (session) => clearAllGrants(sessionIdOf(session)))
  }
}
