/**
 * Опциональная локальная телеметрия dspec: JSONL `.dspec/telemetry.jsonl`
 * без содержимого файлов и секретов. Включается только `telemetry: true`;
 * ошибки записи не влияют на выполнение команд и инструментов.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'

const MAX_LOG_BYTES = 1024 * 1024
const lastRead = new Map()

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
}

export function resetTelemetryState() {
  lastRead.clear()
}
