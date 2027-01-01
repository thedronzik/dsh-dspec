/**
 * Исполнение проверок из утверждённого плана через инструментальный конвейер
 * DSH (`ctx.tools.execute`): approval, sandbox и права сохраняются. Успех
 * кешируется по ключу входа; FAIL/timeout/denied не кешируются; полный лог
 * остаётся файлом, модели возвращается компактный статус.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { checkContractOf, validateExecutionPlan } from './execution-plan.js'
import { buildCheckKey, inputHashes, selectChecks } from './check-dag.js'
import { recordTelemetry } from './telemetry.js'

/** Кеш только памяти процесса, ключ включает sessionId — не межсессионный. */
const cache = new Map()
let sequence = 0

function cacheFile(workspace, specName, id) {
  const safeId = String(id).replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 80) || 'check'
  return path.resolve(workspace, '.dspec', 'check-cache', specName, `${safeId}.json`)
}

function readPersisted(workspace, specName, id, key) {
  try {
    const value = JSON.parse(readFileSync(cacheFile(workspace, specName, id), 'utf8'))
    if (value?.key !== key || value?.status !== 'pass') return null
    if (typeof value.log !== 'string' || value.log === '' || !existsSync(path.resolve(workspace, value.log))) return null
    return value
  } catch {
    return null
  }
}

function writePersisted(workspace, specName, id, result) {
  try {
    const file = cacheFile(workspace, specName, id)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ key: result.key, status: 'pass', log: result.log, exitCode: result.exitCode ?? null, durationMs: result.durationMs ?? 0, preview: result.preview ?? '' })}\n`, 'utf8')
    renameSync(tmp, file)
  } catch {
    // кэш — оптимизация; ошибка записи не отменяет успешную проверку
  }
}

function clearPersisted(workspace, specName, id) {
  try {
    unlinkSync(cacheFile(workspace, specName, id))
  } catch {
    // записи кэша могло не быть
  }
}

export function resetCheckCache() {
  cache.clear()
  sequence = 0
}

function shellNameOf(ctx, agent, given) {
  if (typeof given === 'string' && given !== '') return given
  for (const name of ['pwsh', 'bash', 'shell', 'terminal']) {
    try {
      if (typeof ctx?.tools?.get === 'function' && ctx.tools.get(name, agent) !== undefined) return name
    } catch {
      // scope может быть недоступен в минимальном хосте
    }
  }
  return process.platform === 'win32' ? 'pwsh' : 'bash'
}

function quotePosix(value) {
  return `'${String(value).replace(/'/gu, "'\\''")}'`
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/gu, "''")}'`
}

function commandWithCwd(command, workspace, cwd, shellName) {
  const rel = String(cwd ?? '.').trim()
  if (rel === '' || rel === '.') return command
  const absolute = path.resolve(workspace, rel)
  if (shellName === 'pwsh' || shellName === 'powershell') {
    return `Set-Location -LiteralPath ${quotePowerShell(absolute)}; ${command}`
  }
  return `cd ${quotePosix(absolute)} && ${command}`
}

function textOfResult(result) {
  const content = result?.content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
}

function exitCodeOf(result) {
  for (const candidate of [result?.value?.exitCode, result?.value?.code, result?.meta?.exitCode]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return undefined
}

function classifyResult(result) {
  const text = textOfResult(result)
  if (result?.isError === true) {
    const identity = `${result?.error?.info?.code ?? ''} ${result?.error?.name ?? ''} ${text}`.toLowerCase()
    if (/timeout|timed out|abort|истекло/u.test(identity)) return { status: 'timeout', exitCode: undefined, text }
    if (/denied|deny|approval|запрещ|отказ/u.test(identity)) return { status: 'denied', exitCode: undefined, text }
    return { status: 'fail', exitCode: undefined, text }
  }
  const exitCode = exitCodeOf(result)
  if (exitCode !== undefined && exitCode !== 0) return { status: 'fail', exitCode, text }
  return { status: 'pass', exitCode, text }
}

function writeLog(workspace, specName, id, key, payload) {
  const dir = path.resolve(workspace, '.dspec', 'check-logs', specName)
  mkdirSync(dir, { recursive: true })
  const safeId = String(id).replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 80) || 'check'
  const file = path.join(dir, `${safeId}-${String(key).slice(0, 8)}.log`)
  writeFileSync(file, payload, 'utf8')
  return path.relative(workspace, file).split(path.sep).join('/')
}

/**
 * Выполнить проверки плана.
 * @returns {Promise<{ ok: boolean, results: object[], problems?: string[], error?: string }>}
 */
export async function runChecks({
  ctx,
  agent,
  workspace,
  specDir,
  plan,
  specText = '',
  ids,
  config = {},
  sessionId = '',
  force = false,
  signal,
  callPrefix = '',
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  runtime = process.version,
  shellName = '',
} = {}) {
  if (plan === null || typeof plan !== 'object') return { ok: false, results: [], error: 'нет проверочного контракта (execution-plan.json)' }
  const invalid = validateExecutionPlan(plan, specText)
  if (invalid.problems.length > 0) {
    return { ok: false, results: [], problems: invalid.problems, error: 'execution-plan.json не проходит проверку' }
  }
  const contract = checkContractOf(plan)
  if (contract.length === 0) return { ok: false, results: [], error: 'в execution-plan.json нет проверок' }
  const selection = selectChecks(contract, ids)
  if (!selection.ok) return { ok: false, results: [], problems: selection.problems, error: selection.problems.join('; ') }

  const maxParallel = Number.isInteger(Number(config?.checkMaxParallel)) && Number(config?.checkMaxParallel) > 0
    ? Number(config.checkMaxParallel)
    : 4
  const byId = new Map(selection.contract.map((node) => [node.id, node]))
  const results = new Map()
  const shellNameResolved = shellNameOf(ctx, agent, shellName)
  const specName = path.basename(specDir)

  const runOne = async (node) => {
    const depResults = (node.dependsOn ?? []).map((dep) => results.get(dep)).filter(Boolean)
    if (depResults.some((item) => !['pass', 'cached'].includes(item.status))) {
      return { id: node.id, status: 'blocked', exitCode: undefined, cached: false, durationMs: 0, log: '', key: '', refs: node.refs, preview: '' }
    }
    const dependencies = Object.fromEntries(depResults.map((item) => [item.id, item.key]))
    const inputs = inputHashes(workspace, node.inputs)
    const key = buildCheckKey({ node, env, platform, arch, runtime, inputs, dependencies })
    const cacheKey = `${sessionId}\u0000${specName}\u0000${node.id}`
    if (!force) {
      const hit = cache.get(cacheKey)
      if (hit !== undefined && hit.key === key) {
        return { ...hit.result, cached: true, status: 'pass' }
      }
      const persisted = readPersisted(workspace, specName, node.id, key)
      if (persisted !== null) {
        const result = {
          id: node.id,
          status: 'pass',
          exitCode: persisted.exitCode ?? undefined,
          cached: false,
          durationMs: 0,
          log: persisted.log,
          key,
          refs: node.refs,
          preview: persisted.preview ?? '',
        }
        cache.set(cacheKey, { key, result })
        return { ...result, cached: true }
      }
    }
    const started = Date.now()
    const command = commandWithCwd(node.command, workspace, node.cwd, shellNameResolved)
    const callId = `${callPrefix}${node.id}:${sequence += 1}`
    let outcome
    try {
      if (typeof ctx?.tools?.execute !== 'function') throw new Error(' инструментальный конвейер DSH недоступен')
      const batch = await ctx.tools.execute({
        calls: [{ id: callId, name: shellNameResolved, arguments: { command } }],
        signal: signal ?? new AbortController().signal,
        agent,
        maxParallelToolCalls: 1,
      })
      const result = Array.isArray(batch?.results) ? batch.results[0]?.result : undefined
      if (result === undefined) throw new Error('конвейер не вернул результат проверки')
      outcome = classifyResult(result)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      outcome = { status: 'fail', exitCode: undefined, text: message }
    }
    const durationMs = Date.now() - started
    const preview = outcome.text.split(/\r?\n/u).slice(0, 10).join('\n').slice(0, 900)
    const logPayload = [
      `check: ${node.id}`,
      `command: ${node.command}`,
      `cwd: ${node.cwd}`,
      `status: ${outcome.status}`,
      `exit: ${outcome.exitCode ?? '—'}`,
      `key: ${key}`,
      '',
      outcome.text,
    ].join('\n')
    const log = writeLog(workspace, specName, node.id, key, logPayload)
    const result = {
      id: node.id,
      status: outcome.status,
      exitCode: outcome.exitCode,
      cached: false,
      durationMs,
      log,
      key,
      refs: node.refs,
      preview,
    }
    if (outcome.status === 'pass') {
      cache.set(cacheKey, { key, result })
      writePersisted(workspace, specName, node.id, result)
    } else {
      cache.delete(cacheKey)
      clearPersisted(workspace, specName, node.id)
    }
    recordTelemetry(workspace, config, {
      type: 'check', spec: specName, id: node.id, status: outcome.status, cached: false, durationMs, key: key.slice(0, 12),
    })
    return result
  }

  const record = (item) => {
    results.set(item.id, item)
  }

  for (const layer of selection.layers) {
    const nodes = layer.map((id) => byId.get(id)).filter(Boolean)
    const serial = nodes.filter((node) => node.parallelSafe !== true)
    const parallel = nodes.filter((node) => node.parallelSafe === true)
    for (const node of serial) record(await runOne(node))
    for (let index = 0; index < parallel.length; index += maxParallel) {
      const chunk = parallel.slice(index, index + maxParallel)
      const settled = await Promise.all(chunk.map((node) => runOne(node)))
      for (const item of settled) record(item)
    }
  }
  const ordered = selection.contract.map((node) => results.get(node.id)).filter(Boolean)
  const ok = ordered.length > 0 && ordered.every((item) => ['pass', 'cached'].includes(item.status))
  return {
    ok,
    results: ordered,
    ...(ok ? {} : { error: `проверки не пройдены: ${ordered.filter((item) => !['pass', 'cached'].includes(item.status)).map((item) => `${item.id}:${item.status}`).join(', ')}` }),
  }
}

/** Компактный текст для модели. */
export function renderChecks(result) {
  const lines = [`Проверки: ${result.ok ? 'OK' : 'FAIL'}${result.error ? ` — ${result.error}` : ''}`]
  for (const item of result.results ?? []) {
    lines.push(`- ${item.id}: ${item.status}${item.cached ? ' (cached)' : ''}${item.exitCode !== undefined ? ` exit ${item.exitCode}` : ''} ${item.durationMs}ms log=${item.log || '—'}`)
    if (item.preview) lines.push(...item.preview.split('\n').slice(0, 4).map((line) => `    ${line}`))
  }
  if (result.problems?.length) lines.push(...result.problems.map((problem) => `! ${problem}`))
  return lines.join('\n')
}

/** Путь логов проверок для справки/документации. */
export function checkLogsDir(workspace, specDir) {
  return path.resolve(workspace, '.dspec', 'check-logs', path.basename(specDir))
}

export function hasCheckArtifacts(workspace) {
  return existsSync(path.resolve(workspace, '.dspec', 'check-logs'))
}

export { createHash }
