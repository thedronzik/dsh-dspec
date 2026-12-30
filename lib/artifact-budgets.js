/**
 * Мягкие бюджеты артефактов плана: превышение даёт неблокирующее
 * предупреждение и не меняет стадию/механические проверки.
 */

import { readFile, stat } from 'node:fs/promises'

import { makeIssue } from './status-contract.js'

export const DEFAULT_ARTIFACT_MAX_LINES = 200
export const DEFAULT_EXECUTION_PLAN_MAX_BYTES = 32768

function lineCount(text) {
  const all = String(text ?? '').split('\n')
  return all.at(-1) === '' ? all.length - 1 : all.length
}

/**
 * @param {string} specDir — абсолютный путь каталога спеки.
 * @param {string} specRel — путь спеки относительно workspace для artifact.
 * @param {{ artifactMaxLines?: number|string, executionPlanMaxBytes?: number|string }} [options]
 * @returns {Promise<object[]>} Issue[] с blocking:false
 */
export async function artifactBudgetWarnings(specDir, specRel, options = {}) {
  const issues = []
  const maxLines = Number(options.artifactMaxLines) > 0 ? Number(options.artifactMaxLines) : DEFAULT_ARTIFACT_MAX_LINES
  const maxBytes = Number(options.executionPlanMaxBytes) > 0
    ? Number(options.executionPlanMaxBytes)
    : DEFAULT_EXECUTION_PLAN_MAX_BYTES
  for (const file of ['technical-considerations.md', 'tasks.md']) {
    try {
      const text = await readFile(`${specDir}/${file}`, 'utf8')
      const lines = lineCount(text)
      if (lines > maxLines) {
        issues.push(makeIssue('artifact-over-budget', `${file}: ${lines} строк > бюджета ${maxLines}`, {
          category: 'check', blocking: false, artifact: `${specRel}/${file}`,
        }))
      }
    } catch {
      // нет файла — это не бюджетное предупреждение
    }
  }
  try {
    const size = (await stat(`${specDir}/execution-plan.json`)).size
    if (size > maxBytes) {
      issues.push(makeIssue('artifact-over-budget', `execution-plan.json: ${size} байт > бюджета ${maxBytes}`, {
        category: 'check', blocking: false, artifact: `${specRel}/execution-plan.json`,
      }))
    }
  } catch {
    // нет файла — нечего проверять
  }
  return issues.map((issue) => ({ ...issue, blocking: false, severity: 'warning' }))
}
