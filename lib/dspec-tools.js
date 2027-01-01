/**
 * Инструменты dspec для модели: read-only пул чтения `dspec_context` и
 * пакетные проверки `dspec_check` только из утверждённого плана. Регистрация
 * через `ctx.tools.register` обычным ToolDefinition без импорта dsh-пакетов.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { readConfig, readSessionState, deriveStage } from './state.js'
import { activeSpecForAgent, grantCheckExecution, sessionIdOfAgent } from './plan-guard.js'
import { contextElementsOf, readExecutionPlan } from './execution-plan.js'
import { readContextPool, renderContextPool } from './context-pool.js'
import { approvalIsStale } from './approval.js'
import { renderChecks, runChecks } from './check-runner.js'
import { affectedChecks } from './check-dag.js'
import { recordTelemetry } from './telemetry.js'

function workspaceOfAgent(agent) {
  const header = agent?.session?.header
  for (const candidate of [header?.cwd, header?.workspace, header?.directory, process.cwd()]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return ''
}

function errorValue(text, extra = {}) {
  return { ok: false, text, ...extra }
}

function renderText(value) {
  const text = value !== null && typeof value === 'object' && typeof value.text === 'string' ? value.text : String(value ?? '')
  return [{ type: 'text', text }]
}

function contextDefinition(ctx, baseConfig) {
  return {
    name: 'dspec_context',
    description: 'Прочитать пакет файлов/символов workspace одним запросом с номерами строк и sha256. Возвращает missing/changed/omitted; содержимое не кешируется между вызовами.',
    parameters: {
      type: 'object',
      properties: {
        elements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              symbol: { type: 'string' },
              range: { type: 'array', items: { type: 'number' } },
              reason: { type: 'string' },
              refs: { type: 'array', items: { type: 'string' } },
              expectedSha256: { type: 'string' },
            },
            required: ['path', 'reason', 'refs'],
            additionalProperties: false,
          },
        },
      },
      required: ['elements'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_args, value) => renderText(value) },
    async execute(args, exec) {
      const agent = exec?.agent
      const sessionId = sessionIdOfAgent(agent)
      const workspace = workspaceOfAgent(agent)
      if (workspace === '') return errorValue('dspec_context: нет рабочего каталога сессии')
      const config = await readConfig(workspace, baseConfig.configFile ?? '.dspec/config.json', baseConfig)
      if (config.contextPool === false) return errorValue('dspec_context: пул чтения выключен настройкой contextPool=false')
      const active = activeSpecForAgent(agent, workspace, config)
      if (active === undefined || active.specDir === null) return errorValue('dspec_context: нет активной спеки в этом чате')
      const plan = readExecutionPlan(active.specDir, readFileSyncSafe(path.join(active.specDir, 'functional-spec.md')))
      let elements = Array.isArray(args?.elements) ? args.elements : []
      if (elements.length === 0) elements = contextElementsOf(plan.plan)
      if (elements.length === 0) return errorValue('dspec_context: elements не заданы и в плане нет подсказок контекста')
      const result = readContextPool(workspace, elements, { config, sessionId })
      for (const item of result.items) {
        recordTelemetry(workspace, config, {
          type: 'context', session: sessionId, path: item.path, sha256: item.sha256 ?? '',
          changed: item.changed === true, omitted: item.omitted ?? '', repeated: item.repeated === true,
        })
      }
      return { ok: true, text: renderContextPool(result), items: result.items, omitted: result.omitted }
    },
  }
}

function checkDefinition(ctx, baseConfig) {
  return {
    name: 'dspec_check',
    description: 'Выполнить проверки только из ID утверждённого execution-plan.json через штатный конвейер DSH. Кеширует успешный результат по входам; FAIL/timeout не кешируются.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        changedFiles: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_args, value) => renderText(value) },
    async execute(args, exec) {
      const agent = exec?.agent
      const sessionId = sessionIdOfAgent(agent)
      const workspace = workspaceOfAgent(agent)
      if (workspace === '') return errorValue('dspec_check: нет рабочего каталога сессии')
      const config = await readConfig(workspace, baseConfig.configFile ?? '.dspec/config.json', baseConfig)
      if (config.checkTools === false) return errorValue('dspec_check: пакетные проверки выключены настройкой checkTools=false')
      const active = activeSpecForAgent(agent, workspace, config)
      if (active === undefined || active.specDir === null) return errorValue('dspec_check: нет активной спеки в этом чате')
      const session = agent?.session
      const createdAt = typeof session?.header?.createdAt === 'number' ? session.header.createdAt : 0
      const state = await readSessionState(workspace, baseConfig, sessionId, createdAt)
      const stage = deriveStage(active.specDir, state)
      if (stage !== 'working' && stage !== 'review') {
        return errorValue(`dspec_check: проверки доступны только после Г1 (сейчас ${stage})`)
      }
      const specText = readFileSyncSafe(path.join(active.specDir, 'functional-spec.md'))
      const parsed = readExecutionPlan(active.specDir, specText)
      if (!parsed.exists) return errorValue('dspec_check: нет execution-plan.json с проверочным контрактом')
      if (!parsed.ok) return errorValue('dspec_check: execution-plan.json не проходит проверку', { problems: parsed.problems })
      if (typeof state.approvalHash !== 'string' || state.approvalHash === '') {
        return errorValue('dspec_check: объём ещё не одобрен (нужен /dspec build)')
      }
      if (await approvalIsStale(active.specDir, state)) {
        return errorValue('dspec_check: одобрение устарело — нужен новый Г1 через /dspec build')
      }
      const ids = Array.isArray(args?.changedFiles)
        ? affectedChecks(parsed.plan, args.changedFiles)
        : (Array.isArray(args?.ids) ? args.ids : undefined)
      const prefix = `${String(exec?.callId ?? 'dspec-check')}:`
      const release = grantCheckExecution(sessionId, { prefix })
      try {
        const result = await runChecks({
          ctx,
          agent,
          workspace,
          specDir: active.specDir,
          plan: parsed.plan,
          specText,
          ids,
          config,
          sessionId,
          force: false,
          signal: exec?.signal,
          callPrefix: prefix,
        })
        return { ok: result.ok, text: renderChecks(result), results: result.results, ...(result.error ? { error: result.error } : {}) }
      } finally {
        release()
      }
    },
  }
}

function readFileSyncSafe(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** Зарегистрировать оба инструмента; минимальные хосты без tools пропускаются. */
export function registerDsTools(ctx, config, commandContext) {
  const register = (scope) => {
    if (typeof scope?.tools?.register !== 'function') return
    if (commandContext !== undefined) commandContext.tools = scope.tools
    const toolCtx = { tools: scope.tools }
    scope.tools.register(contextDefinition(toolCtx, config))
    scope.tools.register(checkDefinition(toolCtx, config))
  }
  if (typeof ctx?.inject === 'function') ctx.inject(['tools'], register)
  else if (typeof ctx?.tools?.register === 'function') register(ctx)
}

export { existsSync }
