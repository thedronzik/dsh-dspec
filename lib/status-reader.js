/**
 * Read-only читатель состояния спек для публичного контракта dspecStatus.
 *
 * Здесь только файловые чтения (`readFile`, `readdir`, `stat`, `existsSync`) и
 * вычисление в памяти: никаких функций записи состояния, команд, диалогов,
 * модели и журналов. Каждый вызов сам обходит каталог, без общего кэша;
 * concurrent-вызовы не мешают друг другу.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { checkReport, checkReportCoverage, checkSpec, checkTasks, openQuestions, reportStatuses } from './checks.js'
import { projectReport, projectState } from './project.js'
import { specTopic } from './stage-message.js'
import { buildSnapshot } from './spec-snapshot.js'
import { draftReasonOf } from './panel-facts.js'
import { SPEC_DIR_RE } from './specs.js'
import { normalizeStage, STAGE_MIGRATION, STAGES } from './state.js'

/** Стадия неизвестна (вне STAGES и STAGE_MIGRATION). */
export function isUnknownStage(stage) {
  const value = String(stage ?? '').trim()
  return value !== '' && !STAGES.includes(value) && !Object.hasOwn(STAGE_MIGRATION, value)
}
import { makeIssue } from './status-contract.js'

/** Корень каталога спек: path.resolve(workspace, specsDir). */
export function specsRoot(workspace, specsDir = 'context/spec') {
  return path.resolve(workspace, specsDir ?? 'context/spec')
}

/** Путь для сообщений: через `/` относительно workspace. */
function toPosix(rel) {
  return String(rel).split(path.sep).join('/')
}

/** Прочитать JSON-объект; возвращает `{ value }`, `{ missing: true }` или `{ invalid: true }`. */
async function readJsonObject(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { value: parsed, exists: true }
      : { invalid: true, exists: true }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { missing: true }
    return { invalid: true, exists: true }
  }
}

/** Ошибки перечисления: `{ error }` без исключения. */
async function listEntries(root) {
  try {
    return { entries: await readdir(root, { withFileTypes: true }) }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { entries: [] }
    return { entries: [], error }
  }
}

/**
 * Legacy-слияние в памяти: состояние спеки из её state.json, а если там нет
 * рабочих полей — из legacy-источников (сессия, другие сессии, общий state),
 * с той же нормализацией, но без записи на диск.
 */
async function readSpecStateInMemory(workspace, specsDir, specDir, specRel) {
  const own = await readJsonObject(path.join(specDir, 'state.json'))
  if (own.invalid) return { state: {}, stateProblem: 'invalid', stateValue: null }
  const state = own.exists ? own.value : {}
  const working = ['stage', 'approvedAt', 'acceptedAt'].some((field) => {
    const value = state[field]
    return value !== undefined && value !== '' && value !== null
  })
  if (working) return { state, stateProblem: null, stateValue: state }
  // state.json нет или в нём нет рабочих полей: legacy-источники (сессия,
  // другие сессии, общий state) читаются только в память, без записи.
  const legacy = await legacyStateInMemory(workspace, specsDir, specRel)
  if (legacy === null) return { state, stateProblem: null, stateValue: state }
  return { state: legacy, stateProblem: null, stateValue: { ...legacy, ...state } }
}

/** Очередь legacy-кандидатов для переноса в память, только чтение. */
async function legacyStateInMemory(workspace, specsDir, specRel) {
  const spec = path.basename(specRel)
  const fields = ['stage', 'approvedAt', 'acceptedAt']
  const hasWorking = (item) => item !== null && typeof item === 'object'
    && fields.some((field) => item[field] !== undefined && item[field] !== '' && item[field] !== null)
  const candidates = []
  const sessionsDir = path.resolve(workspace, '.dspec', 'sessions')
  let names = []
  try {
    names = await readdir(sessionsDir)
  } catch {
    names = []
  }
  names.sort()
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const parsed = await readJsonObject(path.join(sessionsDir, name))
    if (parsed.exists && parsed.value !== undefined) candidates.push(parsed.value)
  }
  const shared = await readJsonObject(path.resolve(workspace, '.dspec', 'state.json'))
  if (shared.exists && shared.value !== undefined) candidates.push(shared.value)
  const legacy = candidates.find((item) => item?.spec === spec && hasWorking(item))
  if (legacy === undefined) return null
  const patch = { ...legacy }
  delete patch.spec
  delete patch.session
  const sharedValue = shared.exists && shared.value !== undefined ? shared.value : null
  if (legacy !== sharedValue) {
    for (const field of ['cr', 'mode', 'createdAt', 'source']) {
      if (sharedValue !== null && sharedValue.spec === spec && field in sharedValue && !(field in patch)) patch[field] = sharedValue[field]
    }
  }
  return patch
}

/** Свежесть и статусы отчёта; ошибки чтения — `unreadable`. */
async function readReportFact(specDir, specRel, state, reportExists) {
  const reportRel = `${specRel}/verification-report.md`
  const staleAtRaw = typeof state?.reportStaleAt === 'string' ? state.reportStaleAt.trim() : ''
  const staleAt = Number.isFinite(Date.parse(staleAtRaw)) ? staleAtRaw : null
  const fact = { exists: reportExists === true, fresh: false, staleReason: reportExists === true ? 'unreadable' : 'missing', statuses: { fail: [], notTested: [] }, staleAt }
  if (!fact.exists) return fact
  const file = path.join(specDir, 'verification-report.md')
  let info
  try {
    info = await stat(file)
  } catch {
    fact.exists = false
    fact.staleReason = 'missing'
    return fact
  }
  if (staleAt !== null && info.mtimeMs < Date.parse(staleAt)) {
    fact.staleReason = 'stale'
    return fact
  }
  try {
    const text = await readFile(file, 'utf8')
    fact.fresh = true
    fact.staleReason = null
    fact.statuses = reportStatuses(text)
  } catch {
    fact.fresh = false
    fact.staleReason = 'unreadable'
  }
  return fact
}

/** Собрать снимок одной перечисленной спеки (только чтение). */
async function snapshotOf(workspace, specsDir, entry, config) {
  const root = specsRoot(workspace, specsDir)
  const specDir = path.join(root, entry.dir)
  const specRel = toPosix(path.relative(workspace, specDir))
  const specState = await readSpecStateInMemory(workspace, specsDir, specDir, specRel)
  const state = specState.state ?? {}
  const meta = await readMeta(specDir, entry, specRel)
  entry.id = meta.id
  entry.slug = meta.slug
  const rawFiles = await readFilesFacts(specDir, state)
  const draftText = draftReasonOf(rawFiles)
  const files = { ...rawFiles, checksText: draftText }
  const report = await readReportFact(specDir, specRel, state, files.hasReport)
  const topic = await specTopic(specDir, entry.slug)
  const approvalStale = await approvalStaleReadOnly(specDir, state)
  const project = projectState(workspace, specsDir, config)
  const extraDiagnostics = []
  if (files.hasReport && !report.fresh) {
    extraDiagnostics.push(makeIssue('read-error', `verification-report.md не читается (${report.staleReason})`, {
      category: 'read', blocking: report.staleReason === 'unreadable', artifact: `${specRel}/verification-report.md`,
    }))
  }
  const build = (stageForWarn) => buildSnapshot({
    // Для legacy-спеки без stage.json Stage: Completed даёт done, и тогда
    // одобрение заведомо устарело — панель и снимок это не прячут.
    workspaceRel: specRel,
    specRel,
    id: meta.id,
    slug: meta.slug,
    topic,
    state: specState.stateValue !== undefined ? specState.stateValue : state,
    stateProblem: specState.stateProblem,
    files,
    tasksText: files.tasksText,
    report,
    approvalStale,
    projectWarnings: projectWarning(project, workspace),
    warnings: extraWarnings({ state, specStatus: files.specStatus, specDir, specRel, stage: stageForWarn }),
    extraDiagnostics,
  })
  // Legacy-предупреждение про Status: Completed зависит от итоговой стадии:
  // только если она по-прежнему done (state.json без stage/acceptedAt).
  const first = build(null)
  return first.stage === 'done' && !(first.warnings ?? []).some((item) => item.code === 'legacy-done-mismatch' || item.code === 'legacy-accepted-by-artifact')
    ? build('done')
    : first
}

/** id/slug каталога: из state.json, затем из префикса NNN-. */
async function readMeta(specDir, entry, specRel) {
  const parsed = await readJsonObject(path.join(specDir, 'state.json'))
  const state = parsed.exists && parsed.value !== undefined ? parsed.value : {}
  const legacy = SPEC_DIR_RE.exec(entry.dir)
  const stateId = typeof state.id === 'string' && state.id.trim() !== '' ? state.id.trim() : ''
  const stateSlug = typeof state.slug === 'string' && state.slug.trim() !== '' ? state.slug.trim() : ''
  // Каталог без state.json (или с пустым state) узнаётся по префиксу NNN-slug;
  // state.json с явным id/slug важнее имени каталога (например, ID из ЦРМ).
  const id = stateId !== '' ? stateId : (legacy?.[1] ?? entry.id ?? '')
  const slug = stateSlug !== '' ? stateSlug : (legacy?.[2] ?? entry.slug ?? '')
  void specRel
  return { id, slug }
}

/** Файловые факты спеки: тексты, проверки, открытые вопросы, отчёт. */
async function readFilesFacts(specDir, state) {
  // Наличие проверяется раздельно от чтения: если файл на месте, но не читается,
  // это различие важно для стадии (как у specFiles через existsSync) и для
  // отчёта (`unreadable`, а не `missing`).
  const present = (name) => existsSync(path.join(specDir, name))
  const read = async (name) => {
    try { return await readFile(path.join(specDir, name), 'utf8') } catch { return null }
  }
  const [specText, tasksText, requestText, reportText] = await Promise.all([
    read('functional-spec.md'), read('tasks.md'), read('request.md'), read('verification-report.md'),
  ])
  const hasSpec = present('functional-spec.md')
  const hasTasks = present('tasks.md')
  const hasTech = present('technical-considerations.md')
  const hasReport = present('verification-report.md')
  const quick = String(state?.mode ?? '') === 'quick' || /^[ \t]*[-*][ \t]*\*\*Mode:\*\*[ \t]*quick\b/mi.test(specText ?? '')
  const specCheck = hasSpec ? checkSpec(specText ?? '', { file: 'functional-spec.md', requestText: requestText ?? '' }) : { ok: false, problems: ['нет файла functional-spec.md'] }
  const tasksCheck = !hasTasks ? (quick ? { ok: true, problems: [], skipped: true } : { ok: false, problems: ['нет файла tasks.md'] }) : checkTasks(tasksText ?? '', specText ?? '', { file: 'tasks.md' })
  const reportCheck = hasReport ? checkReport(reportText ?? '', { requireEvidence: true }) : { ok: true, problems: [] }
  const coverageCheck = hasReport && hasSpec ? checkReportCoverage(reportText ?? '', specText ?? '') : { ok: true, problems: [] }
  const markers = hasSpec && specText !== null ? openQuestions(specText) : []
  return {
    quick,
    hasSpec,
    hasTasks,
    hasTech,
    hasReport,
    tasksText: tasksText ?? '',
    specStatus: hasSpec && specText !== null ? (/^-\s*\*\*Status:\*\*\s*Completed\b/mu.test(specText) ? 'Completed' : '') : '',
    specOk: hasSpec && specCheck.ok,
    tasksOk: tasksCheck.ok,
    reportOk: reportCheck.ok,
    coverageOk: coverageCheck.ok,
    hasOpenQuestions: markers.length > 0,
    questions: markers,
    missingPlan: quick ? [] : [
      ...(hasTech ? [] : ['technical-considerations.md']),
      ...(hasTasks ? [] : ['tasks.md']),
    ],
    specProblems: [...(specCheck.problems ?? [])],
    tasksProblems: [...(tasksCheck.problems ?? [])],
    reportProblems: [...(reportCheck.problems ?? [])],
    coverageProblems: [...(coverageCheck.problems ?? [])],
  }
}

/** Устаревшее одобрение без записи: отпечаток артефактов в памяти. */
async function approvalStaleReadOnly(specDir, state) {
  // Известные legacy-алиасы (approved/implemented/verified/completed) — как в
  // approvalIsStale; неизвестная стадия не превращается в draft и не считается
  // одобренной.
  const normalized = normalizeStage(state?.stage)
  const current = ['working', 'review', 'done'].includes(normalized)
  if (!current) return false
  const hash = createHash('sha256')
  const hashable = (text) => String(text ?? '')
    .replace(/^[ \t]*[-*][ \t]*\*\*Status:\*\*.*(?:\r?\n|$)/mu, '')
    .replace(/^(\s*[-*]\s*)\[[xX]\]/gm, '$1[ ]')
  for (const file of ['functional-spec.md', 'technical-considerations.md', 'tasks.md']) {
    try {
      hash.update(`${file}:`)
      hash.update(hashable(await readFile(path.join(specDir, file), 'utf8')))
    } catch {
      hash.update(`${file}:missing`)
    }
  }
  return hash.digest('hex').slice(0, 16) !== state?.approvalHash
}

/** Предупреждение PROJECT.md → Issue без блокировки (текст — projectReport). */
function projectWarning(project, workspace) {
  const level = project?.level ?? 'ok'
  const text = projectReport(project ?? { level: 'ok' })
  if (text === '') return []
  const code = { missing: 'project-missing', over: 'project-over', stale: 'project-stale', behind: 'project-behind' }[level] ?? 'project-unreadable'
  return [makeIssue(code, text, { category: 'project', blocking: false, artifact: projectFileArtifact(project, workspace) })]
}

/** Относительный путь PROJECT.md для Issue.artifact. */
function projectFileArtifact(project, workspace) {
  if (typeof project?.path !== 'string' || project.path === '') return 'PROJECT.md'
  try {
    return toPosix(path.relative(workspace, project.path)) || 'PROJECT.md'
  } catch {
    return 'PROJECT.md'
  }
}

/** Дополнительные предупреждения legacy: done-без-артефактов и Status: Completed. */
function extraWarnings({ state, specStatus, specDir, specRel, stage }) {
  const warnings = []
  if (normalizeStage(state?.stage) === 'done') {
    const missing = (state?.mode === 'quick' ? ['verification-report.md'] : ['tasks.md', 'verification-report.md'])
      .filter((name) => !existsSync(path.join(specDir, name)))
    if (missing.length > 0) {
      warnings.push(makeIssue('legacy-done-mismatch', `Внимание: stage done, но нет ${missing.join(', ')} — состояние унаследовано; переоткройте спеку правкой (/dspec <замечание>).`, { category: 'legacy', blocking: false, artifact: specRel }))
    }
  }
  const acceptedAt = typeof state?.acceptedAt === 'string' ? state.acceptedAt.trim() : ''
  const recordedStage = typeof state?.stage === 'string' ? state.stage.trim() : ''
  if (stage === 'done' && acceptedAt === '' && recordedStage === '' && specStatus === 'Completed') {
    warnings.push(makeIssue('legacy-accepted-by-artifact', 'закрыто по артефакту без отметки приёмки: Status: Completed есть, acceptedAt в state.json нет — /dspec accept не записывал решение', { category: 'legacy', blocking: false, artifact: `${specRel}/functional-spec.md` }))
  }
  return warnings
}

/**
 * Перечислить снимки всех спек workspace. Битый или чужой элемент не роняет
 * список: проблемы складываются в diagnostics (и blockers затронутого снимка).
 * @returns {Promise<{ items: object[], diagnostics: object[] }>}
 */
export async function listSnapshots(workspace, config = {}) {
  const specsDir = config.specsDir ?? 'context/spec'
  const root = specsRoot(workspace, specsDir)
  const { entries, error } = await listEntries(root)
  if (error) {
    return { items: [], diagnostics: [makeIssue('read-error', `не прочитать каталог спек: ${String(error?.message ?? error)}`, { category: 'read', blocking: true, artifact: toPosix(path.relative(workspace, root)) || specsDir })] }
  }
  const diagnostics = []
  const listed = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue
    const specDir = path.join(root, entry.name)
    const specRel = toPosix(path.relative(workspace, specDir))
    let isDirectory = true
    try { isDirectory = (await stat(specDir)).isDirectory() } catch { isDirectory = false }
    if (!isDirectory) continue
    const meta = await readMeta(specDir, entry, specRel)
    if (String(meta.id ?? '').trim() === '' && !SPEC_DIR_RE.test(entry.name)) {
      diagnostics.push(makeIssue('foreign-entry', `каталог «${entry.name}» без id спеки — пропущен`, { category: 'read', blocking: false, artifact: specRel }))
      continue
    }
    listed.push({ dir: entry.name, id: meta.id, slug: meta.slug })
  }
  const items = []
  for (const listedEntry of listed) {
    try {
      items.push(await snapshotOf(workspace, specsDir, listedEntry, config))
    } catch (itemError) {
      diagnostics.push(makeIssue('read-error', `не прочитать спеку «${listedEntry.dir}»: ${String(itemError?.message ?? itemError)}`, { category: 'read', blocking: true, artifact: toPosix(path.relative(workspace, path.join(root, listedEntry.dir))) }))
    }
  }
  items.sort((a, b) => (Number(a.id) - Number(b.id)) || a.dir.localeCompare(b.dir))
  return { items, diagnostics }
}

/**
 * Снимок одной спеки по ref: точное совпадение по dir (basename или путь
 * относительно workspace), затем id, затем slug. Только среди перечисленных.
 */
export async function getSnapshot(workspace, ref, config = {}) {
  const { items, diagnostics } = await listSnapshots(workspace, config)
  const needle = String(ref ?? '').trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  if (needle === '') {
    return { snapshot: null, diagnostics: [...diagnostics, makeIssue('lookup-not-found', 'ссылка на спеку не задана', { category: 'lookup', blocking: true })] }
  }
  // Только точное равенство пути из перечисления: `..`/абсолютные пути не
  // приводятся к другому root — они просто не совпадут и дадут lookup-not-found.
  const byDir = items.filter((item) => item.dir === needle || path.posix.basename(item.dir) === needle)
  const byId = items.filter((item) => item.id === needle)
  const bySlug = items.filter((item) => item.slug === needle)
  // Неоднозначность проверяется внутри каждой категории: два каталога с одним
  // id или slug — ambiguous, а не случайный первый элемент.
  for (const group of [byDir, byId, bySlug]) {
    if (group.length > 1) {
      return { snapshot: null, diagnostics: [...diagnostics, makeIssue('lookup-ambiguous', `ссылка «${needle}» совпала с ${group.length} спеками: ${group.map((item) => item.dir).join(', ')}`, { category: 'lookup', blocking: true })] }
    }
  }
  const snapshot = byDir[0] ?? byId[0] ?? bySlug[0]
  if (snapshot === undefined) {
    return { snapshot: null, diagnostics: [...diagnostics, makeIssue('lookup-not-found', `спека «${needle}» не найдена`, { category: 'lookup', blocking: true })] }
  }
  return { snapshot, diagnostics: [...diagnostics, ...(snapshot.diagnostics ?? [])] }
}
