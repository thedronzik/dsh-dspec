/**
 * Опциональная локальная телеметрия dspec: JSONL `.dspec/telemetry.jsonl`
 * без содержимого файлов и секретов. Включается только `telemetry: true`;
 * ошибки записи не влияют на выполнение команд и инструментов.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const MAX_LOG_BYTES = 1024 * 1024
const lastRead = new Map()
/** Последняя фаза/спека по сессии — для атрибуции usage по этапам. */
const phaseBySession = new Map()

function configSync(workspace, baseConfig = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path.resolve(workspace, baseConfig.configFile ?? '.dspec/config.json'), 'utf8'))
    if (parsed !== null && typeof parsed === 'object') return { ...baseConfig, ...parsed }
  } catch {
    // локального конфига нет
  }
  return baseConfig
}

export function telemetryEnabled(workspace, config = {}) {
  return configSync(workspace, config).telemetry === true
}

/** Дописать событие; при выключенной телеметрии не создаёт файл. */
export function recordTelemetry(workspace, config, event, now = Date.now()) {
  if (workspace === '' || typeof workspace !== 'string') return false
  const effective = configSync(workspace, config)
  if (effective.telemetry !== true) return false
  try {
    const dir = path.resolve(workspace, '.dspec')
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'telemetry.jsonl')
    if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
      renameSync(file, path.join(dir, 'telemetry.jsonl.1'))
    }
    appendFileSync(file, `${JSON.stringify({ ts: now, ...event })}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

function textOfResult(result) {
  const content = result?.content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
}

function workspaceOf(agent) {
  const header = agent?.session?.header
  for (const candidate of [header?.cwd, header?.workspace, header?.directory]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return ''
}

/** Слушатель read-инструментов: считает повторные чтения той же версии. */
export function attachTelemetry(ctx, config) {
  if (typeof ctx?.on !== 'function') return
  ctx.on('tools/result', (exec, result) => {
    try {
      const name = String(exec?.name ?? exec?.definition?.name ?? '')
      if (!['read', 'read_file', 'dspec_context'].includes(name)) return
      if (name === 'dspec_context') return
      const agent = exec?.agent
      const workspace = workspaceOf(agent)
      if (workspace === '') return
      const effective = configSync(workspace, config)
      if (effective.telemetry !== true) return
      if (result?.isError === true) return
      const args = exec?.arguments ?? {}
      const file = String(args.file_path ?? args.path ?? '')
      if (file === '') return
      const text = textOfResult(result)
      const hash = createHash('sha256').update(text).digest('hex')
      const sessionId = String(agent?.session?.header?.id ?? agent?.session?.id ?? '')
      const key = `${sessionId}\u0000${file}`
      const previous = lastRead.get(key)
      lastRead.set(key, hash)
      recordTelemetry(workspace, effective, {
        type: 'read',
        session: sessionId,
        tool: name,
        path: file,
        sha256: hash,
        repeated: previous === hash,
      })
    } catch {
      // телеметрия не должна ломать инструмент
    }
  })
  ctx.on('session/event', (session, event) => {
    try {
      const header = session?.header ?? session ?? {}
      const workspace = [header?.cwd, header?.workspace, header?.directory].find((value) => typeof value === 'string' && value !== '') ?? ''
      if (workspace === '') return
      const effective = configSync(workspace, config)
      if (effective.telemetry !== true) return
      const sessionId = String(session?.id ?? header?.id ?? '')
      if (event?.type === 'subagent/descriptor') {
        const parentId = String(header?.parentSession ?? session?.parentSession ?? '')
        const inherited = phaseBySession.get(parentId) ?? { spec: '', stage: 'build' }
        const label = String(event?.data?.label ?? '')
        phaseBySession.set(sessionId, {
          spec: inherited.spec,
          stage: /ревью|review|blind/iu.test(label) ? 'review' : inherited.stage,
        })
        return
      }
      if (event?.type === 'llm/retry') {
        const phase = phaseBySession.get(sessionId) ?? {}
        const failure = event?.data?.failure ?? event?.data?.retry ?? {}
        recordTelemetry(workspace, effective, {
          type: 'retry',
          origin: 'transport',
          kind: String(failure?.code ?? failure?.type ?? 'TRANSPORT'),
          session: sessionId,
          spec: phase.spec ?? '',
          phase: phase.stage ?? 'unknown',
        })
        return
      }
      const usage = usageOfEvent(event)
      if (usage === null) return
      const phase = phaseBySession.get(sessionId) ?? {}
      recordTelemetry(workspace, effective, {
        type: 'usage',
        session: sessionId,
        spec: phase.spec ?? '',
        phase: phase.stage ?? 'unknown',
        ...usage,
      })
    } catch {
      // телеметрия не должна ломать событие сессии
    }
  })
}

export function resetTelemetryState() {
  lastRead.clear()
  phaseBySession.clear()
}

/** Запомнить этап сессии для usage-событий (вызывается при доставке промпта). */
export function rememberStagePhase({ session = '', spec = '', stage = '' } = {}) {
  if (typeof session !== 'string' || session === '') return
  phaseBySession.set(session, { spec: String(spec ?? ''), stage: String(stage ?? '') })
}

/** Число из первого найденного поля usage. */
function usageNumber(source, names) {
  if (source === null || typeof source !== 'object') return 0
  for (const name of names) {
    const value = Number(source[name])
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}

/** Достать usage из события сессии (форма зависит от рантайма; best effort). */
export function usageOfEvent(event) {
  if (event === null || typeof event !== 'object') return null
  const source = event.usage ?? event.message?.usage ?? event.data?.usage ?? event.payload?.usage
  if (source === null || typeof source !== 'object') return null
  const input = usageNumber(source, ['input', 'inputTokens', 'promptTokens', 'prompt_tokens'])
  const output = usageNumber(source, ['output', 'outputTokens', 'completionTokens', 'completion_tokens'])
  const cacheRead = usageNumber(source, ['cacheRead', 'cacheReadTokens', 'cache_read_input_tokens', 'cache_read'])
  if (input + output + cacheRead === 0) return null
  return { input, output, cacheRead, billed: input + output }
}

/**
 * Сводка usage и retry из `.dspec/telemetry.jsonl`: по спекам, фазам и фичам.
 * Читает только JSONL; отсутствие файла — пустая сводка.
 */
export function summarizeUsage(workspace) {
  const file = path.resolve(workspace, '.dspec', 'telemetry.jsonl')
  const bySpec = new Map()
  const byPhase = new Map()
  const retries = new Map()
  const retriesByOrigin = { plugin: {}, transport: {} }
  let lines = []
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
  } catch {
    lines = []
  }
  const add = (map, key, patch) => {
    const current = map.get(key) ?? { input: 0, output: 0, cacheRead: 0, billed: 0 }
    map.set(key, {
      input: current.input + (patch.input ?? 0),
      output: current.output + (patch.output ?? 0),
      cacheRead: current.cacheRead + (patch.cacheRead ?? 0),
      billed: current.billed + (patch.billed ?? 0),
    })
  }
  for (const line of lines) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type === 'usage') {
      const spec = String(event.spec ?? '') || '(без фичи)'
      const phase = String(event.phase ?? 'unknown')
      add(bySpec, spec, event)
      add(byPhase, phase, event)
    } else if (event?.type === 'retry') {
      const spec = String(event.spec ?? '') || '(без фичи)'
      retries.set(spec, (retries.get(spec) ?? 0) + 1)
      const origin = event.origin === 'transport' ? 'transport' : 'plugin'
      retriesByOrigin[origin][spec] = (retriesByOrigin[origin][spec] ?? 0) + 1
    }
  }
  return {
    bySpec: Object.fromEntries(bySpec),
    byPhase: Object.fromEntries(byPhase),
    retries: Object.fromEntries(retries),
    retriesByOrigin,
  }
}

/**
 * Один автоматический plugin-retry на фичу (пустой ответ модели).
 * Транспортные повторы DSH квоту не расходуют.
 */
export function claimPluginRetry(workspace, spec) {
  if (workspace === '' || typeof workspace !== 'string') return false
  const key = String(spec ?? '') || '(без фичи)'
  const file = path.resolve(workspace, '.dspec', 'retry-ledger.json')
  let ledger = {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) ledger = parsed
  } catch {
    ledger = {}
  }
  const used = Number(ledger[key] ?? 0)
  if (used >= 1) return false
  ledger[key] = used + 1
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}
