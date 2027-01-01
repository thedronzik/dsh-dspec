/**
 * `/dspec usage [<id>]`: сводка usage по фазам и фичам, retry и мягкие
 * бюджеты. Только чтение телеметрии; превышение бюджета — предупреждение,
 * работа не отменяется.
 */

import { readConfig } from '../state.js'
import { summarizeUsage } from '../telemetry.js'

function line(label, value) {
  return `${label}: billed ${value.billed}, input ${value.input}, output ${value.output}, cache-read ${value.cacheRead}`
}

/**
 * @param {object} commandContext
 * @param {object} invocation
 * @param {{ workspace: string, rest?: string }} options
 */
export async function usageCommand(commandContext, invocation, { workspace, rest = '' }) {
  const config = await readConfig(workspace, commandContext.config.configFile, commandContext.config)
  if (config.telemetry !== true) {
    return { kind: 'success', text: 'Телеметрия dspec выключена. Включите `telemetry: true` в .dspec/config.json — после этого usage и retry начнут собираться.' }
  }
  const summary = summarizeUsage(workspace)
  const filter = String(rest ?? '').trim()
  const specs = Object.entries(summary.bySpec).filter(([spec]) => filter === '' || spec.includes(filter))
  const phases = Object.entries(summary.byPhase)
  if (specs.length === 0 && phases.length === 0) {
    return { kind: 'success', text: 'Usage пока пуст: телеметрия включена, но событий расхода ещё нет.' }
  }
  const lines = ['## Usage dspec']
  if (phases.length > 0) {
    lines.push('', 'По фазам:')
    for (const [phase, value] of phases.sort(([a], [b]) => a.localeCompare(b))) lines.push(`- ${phase} — ${line('', value).slice(2)}`)
  }
  if (specs.length > 0) {
    lines.push('', 'По фичам:')
    for (const [spec, value] of specs.sort(([a], [b]) => a.localeCompare(b))) {
      const retries = summary.retries[spec] ?? 0
      const plugin = summary.retriesByOrigin.plugin[spec] ?? 0
      const transport = summary.retriesByOrigin.transport[spec] ?? 0
      lines.push(`- ${spec} — ${line('', value).slice(2)}, retry ${retries} (plugin ${plugin}, transport ${transport})`)
    }
  }
  // Мягкие бюджеты: только предупреждение.
  const perFeature = Number(config.budgetTokensPerFeature) || 0
  const perSpec = Number(config.budgetTokensPerSpec) || 0
  const over = []
  if (perFeature > 0) {
    for (const [spec, value] of specs) {
      if (value.billed > perFeature) over.push(`${spec}: billed ${value.billed} > бюджета фичи ${perFeature}`)
    }
  }
  if (perSpec > 0) {
    const totals = new Map()
    for (const [spec, value] of specs) {
      const group = spec.split('-')[0] || spec
      totals.set(group, (totals.get(group) ?? 0) + value.billed)
    }
    for (const [group, billed] of totals) {
      if (billed > perSpec) over.push(`${group}: billed ${billed} > бюджета спеки ${perSpec}`)
    }
  }
  if (over.length > 0) {
    lines.push('', '⚠️ Мягкие бюджеты превышены (работа не отменяется):')
    for (const item of over) lines.push(`- ${item}`)
  }
  return { kind: 'success', text: lines.join('\n') }
}
