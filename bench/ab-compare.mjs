/**
 * Парный A/B dspec: не менее 12 задач, одинаковая модель и настройки.
 *
 * Использование:
 *   node bench/ab-compare.mjs manifest.json [--json]
 *
 * Манифест:
 * { "model": "...", "settings": "...", "tasks": [
 *   { "id": "task-1",
 *     "base":  { "session": "<каталог/файл журнала>", "telemetry": "<telemetry.jsonl>", "outcome": { "acFirstPass": true, "defects": 0 } },
 *     "treat": { ... } }, ... ] }
 *
 * Метрики и вердикт считает чистая функция evaluateAb; CLI читает журналы.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readSessionStats, readTelemetryStats } from './session-stats.mjs'

export const MIN_TASKS = 12

function median(values) {
  const sorted = [...values].filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function percentile(values, p) {
  const sorted = [...values].filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[rank]
}

function side(tasks, name) {
  const rows = tasks.map((task) => task[name])
  const reads = rows.reduce((sum, row) => sum + row.reads, 0)
  const repeated = rows.reduce((sum, row) => sum + row.repeatedReads, 0)
  return {
    stepsMedian: median(rows.map((row) => row.steps)),
    billedAvg: rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.billed, 0) / rows.length,
    durationP50: percentile(rows.map((row) => row.durationMs), 50),
    durationP95: percentile(rows.map((row) => row.durationMs), 95),
    repeatedReadRate: reads === 0 ? 0 : repeated / reads,
    rerunChecks: rows.reduce((sum, row) => sum + row.rerunChecks, 0),
    acFirstPassRate: rows.length === 0 ? 0 : rows.filter((row) => row.acFirstPass === true).length / rows.length,
    defects: rows.reduce((sum, row) => sum + (Number(row.defects) || 0), 0),
  }
}

/** Оценка парных задач по порогам плана. */
export function evaluateAb(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const problems = []
  if (list.length < MIN_TASKS) problems.push(`нужно не менее ${MIN_TASKS} пар задач, дано ${list.length}`)
  const base = side(list, 'base')
  const treat = side(list, 'treat')
  const stepRatio = base.stepsMedian === 0 ? 1 : treat.stepsMedian / base.stepsMedian
  const billedRatio = base.billedAvg === 0 ? 1 : treat.billedAvg / base.billedAvg
  const targets = {
    steps: stepRatio <= 0.75,
    repeatedReads: treat.repeatedReadRate <= 0.05,
    checksReused: treat.rerunChecks === 0,
  }
  const guardrails = {
    billed: billedRatio <= 1.1,
    acFirstPass: treat.acFirstPassRate >= base.acFirstPassRate,
    defects: treat.defects <= base.defects,
    p50: treat.durationP50 <= base.durationP50,
    p95: treat.durationP95 <= base.durationP95,
  }
  const pass = problems.length === 0 && Object.values(targets).every(Boolean) && Object.values(guardrails).every(Boolean)
  return {
    pass,
    problems,
    targets,
    guardrails,
    metrics: {
      tasks: list.length,
      base,
      treat,
      stepRatio,
      billedRatio,
    },
    recommended: { projectMap: pass, roleLenses: pass },
  }
}

function enrich(sideValue, manifestDir) {
  const base = sideValue === null || typeof sideValue !== 'object' ? {} : sideValue
  const stats = base.session ? readSessionStats(path.resolve(manifestDir, base.session)) : {}
  const telemetry = readTelemetryStats(base.telemetry ? path.resolve(manifestDir, base.telemetry) : '')
  const outcome = base.outcome !== null && typeof base.outcome === 'object' ? base.outcome : {}
  return {
    steps: stats.steps ?? Number(base.steps) ?? 0,
    billed: stats.billed ?? Number(base.billed) ?? 0,
    durationMs: stats.durationMs ?? Number(base.durationMs) ?? 0,
    reads: telemetry.reads,
    repeatedReads: telemetry.repeatedReads,
    rerunChecks: telemetry.rerunChecks,
    acFirstPass: outcome.acFirstPass === true,
    defects: Number(outcome.defects) || 0,
  }
}

export function readManifest(file) {
  const absolute = path.resolve(file)
  const manifest = JSON.parse(readFileSync(absolute, 'utf8'))
  const dir = path.dirname(absolute)
  const tasks = (Array.isArray(manifest.tasks) ? manifest.tasks : []).map((task) => ({
    id: task.id,
    base: enrich(task.base, dir),
    treat: enrich(task.treat, dir),
  }))
  return { manifest, tasks }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]
  if (file === undefined) {
    console.error('Использование: node bench/ab-compare.mjs manifest.json [--json]')
    process.exit(2)
  }
  const { manifest, tasks } = readManifest(file)
  const result = evaluateAb(tasks)
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ model: manifest.model ?? '', settings: manifest.settings ?? '', ...result }, null, 2))
  } else {
    console.log(`A/B: ${result.pass ? 'PASS' : 'FAIL'} (задач ${result.metrics.tasks})`)
    console.log(`шаги: ${result.metrics.base.stepsMedian} → ${result.metrics.treat.stepsMedian} (${Math.round(result.metrics.stepRatio * 100)}%)`)
    console.log(`billed: ${Math.round(result.metrics.base.billedAvg)} → ${Math.round(result.metrics.treat.billedAvg)} (${Math.round(result.metrics.billedRatio * 100)}%)`)
    console.log(`повторные чтения: ${Math.round(result.metrics.treat.repeatedReadRate * 100)}%, перезапуски проверок: ${result.metrics.treat.rerunChecks}`)
    console.log(`рекомендация: projectMap=${result.recommended.projectMap}, roleLenses=${result.recommended.roleLenses}`)
    if (result.problems.length > 0) console.log(result.problems.join('\n'))
  }
}
