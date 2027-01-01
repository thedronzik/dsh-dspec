/**
 * Один ревьюер на фичу и компактный пакет для него.
 *
 * Решение о риске резервируется до вызова модели. Повторный verify/build
 * видит уже выполненное ревью и не просит нового субагента; реальный дефект
 * дальше живёт как FAIL проверки. Пакет содержит только AC, затронутые файлы
 * и команды, а не полные артефакты.
 */

import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const permits = new Map()

function safeName(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 100) || 'spec'
}

function ledgerDir(workspace) {
  return path.resolve(workspace, '.dspec', 'reviews')
}

export function reviewLedgerPath(workspace, specDir) {
  return path.join(ledgerDir(workspace), `${safeName(path.basename(specDir))}.json`)
}

async function readLedger(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Зарезервировать единственное ревью фичи.
 * @returns {Promise<{allocated: boolean, ledger: object}>}
 */
export async function allocateReview({ workspace, specDir, sessionId = '', reasons = [], files = [] }) {
  const file = reviewLedgerPath(workspace, specDir)
  await mkdir(path.dirname(file), { recursive: true })
  const existing = await readLedger(file)
  if (existing !== null) return { allocated: false, ledger: existing }
  const ledger = {
    version: 1,
    spec: path.basename(specDir),
    sessionId: String(sessionId ?? ''),
    reasons: [...new Set((Array.isArray(reasons) ? reasons : []).map(String))],
    files: [...new Set((Array.isArray(files) ? files : []).map(String))].slice(0, 20),
    allocationId: safeName(path.basename(specDir)),
    allocatedAt: new Date().toISOString(),
    status: 'allocated',
  }
  let handle
  try {
    handle = await open(file, 'wx')
    await handle.writeFile(`${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    return { allocated: true, ledger }
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return { allocated: false, ledger: (await readLedger(file)) ?? ledger }
    }
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Разрешение на один reviewer-вызов в текущем процессе. */
export function issueReviewPermit(specDir, allocationId) {
  permits.set(path.resolve(specDir), { allocationId: String(allocationId), issuedAt: Date.now() })
}

/** Потратить permit; без него новый ревьюер запрещён. */
export function consumeReviewPermit(specDir) {
  const key = path.resolve(specDir)
  if (!permits.has(key)) return false
  permits.delete(key)
  return true
}

export function clearReviewPermits() {
  permits.clear()
}

/** Является ли вызов инструмента запуском нового ревьюера. */
export function isReviewerCall(exec) {
  const name = String(exec?.name ?? exec?.definition?.name ?? '')
  if (!(name === 'delegate' || name.startsWith('subagent'))) return false
  const args = exec?.arguments ?? {}
  if (args.library_id === 'reviewer') return true
  const text = [args.description, args.prompt, args.name, args.label]
    .filter((item) => typeof item === 'string').join('\n')
  return /dspec-review:|слепое ревью|blind review/iu.test(text)
}

/** Файлы, упомянутые в задачах: минимальный вход ревьюера. */
export function filesFromTasks(tasksText) {
  const files = new Set()
  for (const match of String(tasksText ?? '').matchAll(/[A-Za-z0-9_./-]+\.(?:[cm]?js|tsx?|jsx|json|md|css|html|py|go|rs|cs)\b/gu)) {
    const file = match[0].replace(/^\.\//u, '')
    if (!file.startsWith('.dspec/') && file !== 'tasks.md' && file !== 'functional-spec.md' && file !== 'technical-considerations.md') files.add(file)
  }
  return [...files].sort().slice(0, 12)
}

/** Компактный вход ревьюера: AC, файлы, причина риска, без полной спеки. */
export function buildReviewPack({ specRel = '', reasons = [], files = [], specText = '' }) {
  const acs = []
  for (const match of String(specText ?? '').matchAll(/^[ \t]*[-*]?[ \t]*\[[ xX-]\][ \t]+(AC-\d+[^\n]*)/gmu)) {
    const line = match[0].replace(/\s+/gu, ' ').trim()
    if (!acs.includes(line)) acs.push(line)
    if (acs.length >= 20) break
  }
  const lines = [
    `# Review pack: ${specRel}`,
    '',
    `Риск: ${(reasons ?? []).join('; ') || 'не указан'}`,
    '',
    '## AC',
    ...(acs.length > 0 ? acs.map((line) => `- ${line}`) : ['- AC смотри в изменениях и тестах']),
    '',
    '## Файлы',
    ...((files ?? []).length > 0 ? files.map((file) => `- ${file}`) : ['- изменённые файлы из diff']),
    '',
    '## Что проверить',
    '- соответствие изменений AC; тесты проверяют поведение, а не имитируют;',
    '- нет заглушек и TODO; расхождения с техспекой — отдельной строкой;',
    '- верни PASS/FAIL, проблемы `файл:строка | severity | проблема | как проверить`.',
    '',
    'Читай только этот пакет и перечисленные изменённые файлы. Полные артефакты и историю не загружай.',
  ]
  return `${lines.join('\n').slice(0, 8000)}\n`
}

export async function writeReviewPack({ workspace, specDir, ledger, specText = '', files = [], reasons = [] }) {
  const dir = path.join(ledgerDir(workspace), safeName(path.basename(specDir)))
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `${safeName(ledger.allocationId)}.md`)
  const specRel = path.relative(workspace, specDir).split(path.sep).join('/')
  await writeFile(file, buildReviewPack({ specRel, reasons, files, specText }), 'utf8')
  return path.relative(workspace, file).split(path.sep).join('/')
}
