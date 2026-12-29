/**
 * Чтение метрик журналов сессий DSH для парного A/B (шаги, billed, время).
 * Поддерживает .jsonl и .jsonl.zstd, живые и headless-события.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function frames(raw) {
  const starts = []
  for (let i = raw.indexOf(MAGIC); i !== -1; i = raw.indexOf(MAGIC, i + 4)) starts.push(i)
  const out = []
  let index = 0
  while (index < starts.length) {
    const start = starts[index]
    let end = -1
    for (let next = index + 1; next < starts.length; next += 1) {
      try {
        zstdDecompressSync(raw.subarray(start, starts[next]))
        end = starts[next]
        break
      } catch {
        // магия внутри сжатого кадра — пробуем следующий
      }
    }
    if (end === -1) {
      try {
        zstdDecompressSync(raw.subarray(start))
        end = raw.length
      } catch {
        break
      }
    }
    out.push([start, end])
    index = starts.indexOf(end)
    if (index === -1) break
  }
  return out
}

function readTranscript(file) {
  const raw = readFileSync(file)
  if (!file.endsWith('.zstd')) return raw.toString('utf8')
  return frames(raw).map(([start, end]) => zstdDecompressSync(raw.subarray(start, end)).toString('utf8')).join('')
}

function filesOf(target, depth = 0) {
  const stat = statSync(target)
  if (stat.isFile()) return [target]
  const out = []
  for (const name of readdirSync(target)) {
    const file = join(target, name)
    const info = statSync(file)
    if (info.isFile()) {
      if (name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd')) out.push(file)
    } else if (depth < 2) {
      out.push(...filesOf(file, depth + 1))
    }
  }
  return out
}

/** Суммарные метрики журнала: шаги, billed, длительность. */
export function readSessionStats(target) {
  const files = filesOf(target)
  const out = { steps: 0, billed: 0, durationMs: 0, files: files.length }
  let first = 0
  let last = 0
  for (const file of files) {
    for (const line of readTranscript(file).split(/\r?\n/u)) {
      if (line.trim() === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (typeof event.time === 'number') {
        if (first === 0 || event.time < first) first = event.time
        if (event.time > last) last = event.time
      }
      const usage = event.type === 'assistant/message'
        ? event.data?.usage
        : event.type === 'status' && event.phase === 'step_end'
          ? event.usage
          : undefined
      if (usage === undefined) continue
      out.steps += 1
      out.billed += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
    }
  }
  out.durationMs = last > first ? last - first : 0
  return out
}

/** Прочитать телеметрию dspec: повторы чтений и перезапуски проверок. */
export function readTelemetryStats(file) {
  const out = { reads: 0, repeatedReads: 0, checks: 0, rerunChecks: 0 }
  if (typeof file !== 'string' || file === '') return out
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return out
  }
  const seenCheckKeys = new Set()
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'read' || event.type === 'context') {
      out.reads += 1
      if (event.repeated === true) out.repeatedReads += 1
    }
    if (event.type === 'check') {
      out.checks += 1
      const key = String(event.key ?? '')
      if (key !== '' && seenCheckKeys.has(key)) out.rerunChecks += 1
      if (key !== '') seenCheckKeys.add(key)
    }
  }
  return out
}
