/**
 * Общий контекст команд: то, что раньше лежало вложенными помощниками внутри
 * `apply`. Обработчики команд получают этот объект и возвращают `{ kind, text }`.
 *
 * Здесь только чтение состояния, стадий и вызовы хоста — тексты ответов живут
 * в модулях команд. Список спек и активный снимок приходят из общего
 * вычислителя (`status-reader.js` + `spec-snapshot.js`).
 */

import { existsSync, readFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { deriveStage, hasWorkingState, listSpecs, normalizeState, readConfig, readSpecState, readState, sessionStatePath, sessionStates, specFiles, STAGE_MIGRATION, STAGES } from '../state.js'
import { machineChecks } from '../router.js'
import { parseSlices, progress } from '../checks.js'
import { projectFileRel, projectState } from '../project.js'
import { specStatusOf } from '../status-ui.js'
import { nextStepFor } from '../stage-message.js'
import { getSnapshot, listSnapshots } from '../status-reader.js'

/**
 * Стадии всех спек каталога по их собственным `state.json` (FR-005 спеки 025):
 * стадия из общего снимка каталога — одно правило для панели, статуса и сервиса.
 *
 * @param {string} root — каталог спек.
 * @param {Array<{ dir: string, id?: string, slug?: string }>} specs — результат listSpecs.
 * @returns {Promise<Map<string, string>>} стадия по каталогу спеки.
 */
export async function stagesBySpec(root, specs) {
  const stages = new Map()
  for (const spec of specs ?? []) {
    const specDir = path.join(root, spec.dir)
    stages.set(spec.dir, await stageOfSnapshot(specDir, root))
  }
  return stages
}

/**
 * Собрать контекст для обработчиков команд.
 *
 * @param {{ ctx: object, config: object }} input
 */
export function createCommandContext({ ctx, config }) {
  /** Стадия спеки по файлам и её состоянию. */
  const stageFor = (specDir, state) => deriveStage(specDir, state ?? {})

  /** Собрать снимок состояния: спеки, активная спека, стадии. */
  const inspectStatus = async (invocation, workspace) => {
    const root = path.resolve(workspace, config.specsDir)
    const specs = await listSpecs(root)
    const session = await resolveSession(invocation, workspace)
    // `/dspec status` только читает: состояние сессии/спеки сливается в памяти
    // (без записи миграции), сырые state.json с неизвестной стадией остаются
    // видимыми как unknown (AC-020).
    const state = session === undefined ? {} : await mergeSessionStateInMemory(workspace, config, session.id, session.createdAt)
    const localConfig = await readConfig(workspace, config.configFile, config)
    const stages = await stagesBySpec(root, specs)
    const active = specs.find((spec) => spec.dir === state.spec)
    return {
      root,
      specs,
      state,
      localConfig,
      stages,
      active,
      hasProject: existsSync(path.resolve(workspace, projectFileRel(workspace, config))),
      project: projectState(workspace, config.specsDir, localConfig),
      stage: active === undefined ? undefined : stages.get(active.dir),
      session,
      stateFile: session === undefined ? config.stateFile : stateFileOf(workspace, session),
      specDir: active === undefined ? undefined : path.join(root, active.dir),
    }
  }

  /** Путь спеки для промпта и сообщений: всегда относительно workspace, через `/`. */
  const relativeSpecPath = (workspace, specDir) => path.relative(workspace, specDir).split(path.sep).join('/')

  /** Каталог спеки из state: `../` не должен выводить за пределы каталога спек. */
  const specDirOf = (workspace, specsDir, spec) => {
    const root = path.resolve(workspace, specsDir)
    const dir = path.resolve(root, spec)
    if (dir !== root && !dir.startsWith(root + path.sep)) {
      throw new Error(`спека «${spec}»: путь вне ${specsDir}`)
    }
    return dir
  }

  /** События журнала сессии: DSH отдаёт их методом, а не полем `events`. */
  const eventsOfSession = (session) => {
    if (Array.isArray(session?.events)) return session.events
    try {
      if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents(0)
      if (typeof session?.ownEvents === 'function') return session.ownEvents()
    } catch {
      // журнал недоступен — работаем без него
    }
    return []
  }

  /** id и имя текущей сессии: состояние и статус привязаны к ним. */
  const sessionInfoOf = (invocation) => {
    const session = invocation?.agent?.session
    const id = String(session?.header?.id ?? session?.id ?? process.env.DSH_SESSION_ID ?? '')
    let name = ''
    for (const candidate of [session?.title, session?.name, session?.header?.title]) {
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        name = candidate.trim()
        break
      }
    }
    if (name === '') {
      const events = eventsOfSession(session)
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
          name = event.data.title.trim()
          break
        }
      }
    }
    const rawCreated = session?.header?.createdAt ?? session?.createdAt
    const createdAt = typeof rawCreated === 'number' && Number.isFinite(rawCreated) ? rawCreated : 0
    return { id, name, createdAt }
  }

  /** Имя сессии для состояния; пустое берётся из темы. */
  const sessionNameFor = (name, fallback = '') => {
    const current = String(name ?? '').trim()
    if (current !== '') return current
    const text = String(fallback ?? '').replace(/\s+/gu, ' ').trim()
    if (text === '') return ''
    return text.length > 80 ? `${text.slice(0, 79)}…` : text
  }

  /** Спросить человека через хост-сервис вопросов. */
  const askUser = async (invocation, questions) => {
    const service = ctx.get('userQuestions')
    if (service === undefined || typeof service.ask !== 'function') return undefined
    const attempt = async (agent) => service.ask({
      ...(agent === undefined ? {} : { agent }),
      questions,
    })
    try {
      return await attempt(invocation?.agent)
    } catch {
      try {
        return await attempt(undefined)
      } catch {
        return undefined
      }
    }
  }

  /** Найти состояние сессии: по id, по имени или спросить при неоднозначности. */
  const resolveSession = async (invocation, workspace) => {
    const { id, name, createdAt } = sessionInfoOf(invocation)
    if (id === '') return { id: '', name: '', createdAt }
    if (existsSync(sessionStatePath(workspace, id))) return { id, name, createdAt }
    if (name !== '') {
      const matches = (await sessionStates(workspace)).filter((item) => item.state?.session?.name === name)
      if (matches.length === 1) {
        return { id: String(matches[0].state.session?.id ?? id), name, createdAt }
      }
      if (matches.length > 1) {
        const options = matches.map((item) => ({
          label: `${item.state.session?.id ?? '?'} — ${name}`,
          description: item.state?.spec ?? '(нет спеки)',
        }))
        const answer = await askUser(invocation, [{
          id: 'session',
          header: 'Сессия',
          question: `Несколько сессий с именем «${name}». Чьё состояние открыть?`,
          options,
        }])
        const selected = answer?.answers?.find((item) => item.id === 'session')?.selected?.[0]
        const hit = matches.find((item) => `${item.state.session?.id ?? '?'} — ${name}` === selected)
        if (hit === undefined) return undefined
        return { id: String(hit.state.session?.id ?? id), name, createdAt }
      }
    }
    return { id, name, createdAt }
  }

  /** Относительный путь файла состояния сессии (или общий state без id). */
  const stateFileOf = (workspace, session) => session.id === ''
    ? config.stateFile
    : path.relative(workspace, sessionStatePath(workspace, session.id)).split(path.sep).join('/')

  /** Подпись стадии — само значение стадии. */
  const stageLabel = (specDir, stage) => {
    const current = String(stage ?? 'draft')
    if (current !== 'draft' && current !== 'ready') return current
    if (!machineChecks(specDir).ok) return `${current} (осталось: spec)`
    if (openQuestionsOf(specDir)) return `${current} (есть открытые вопросы)`
    if (current === 'ready') return `${current} (build доступен)`
    const files = specFiles(specDir)
    const missing = Array.isArray(files.missingPlan) ? files.missingPlan : []
    if (missing.length > 0) return `${current} (осталось: ${missing.join(', ')})`
    if (!files.tasksOk) return `${current} (проверки задач не проходят, build недоступен)`
    return `${current} (спека заполнена, работы ещё не спланированы)`
  }

  /** Открытые вопросы к пользователю в спеке: маркеры `[NEEDS CLARIFICATION: …]`. */
  const openQuestionsOf = (specDir) => specFiles(specDir).hasOpenQuestions

  /** Следующий шаг с поправкой на незаполненный шаблон, вопросы и план. */
  const nextFor = (specDir, stage) => nextStepFor(
    stage,
    machineChecks(specDir).ok,
    openQuestionsOf(specDir),
    specFiles(specDir).missingPlan,
  )

  /** Прогресс по tasks.md числами. */
  const progressOf = (specDir) => {
    const file = path.join(specDir, 'tasks.md')
    if (!existsSync(file)) return undefined
    let info
    try {
      info = progress(readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
    if (info.slicesTotal === 0 && info.tasksTotal === 0) return undefined
    return {
      slicesDone: info.slicesDone,
      slicesTotal: info.slicesTotal,
      tasksDone: info.tasksDone,
      tasksTotal: info.tasksTotal,
      currentTask: info.currentTask === null ? '' : String(info.currentTask),
    }
  }

  /** `Status:` из functional-spec.md. */
  const specStatusAt = async (specDir) => {
    try {
      return specStatusOf(await readFile(path.join(specDir, 'functional-spec.md'), 'utf8'))
    } catch {
      return specStatusOf('')
    }
  }

  /** Сколько слайсов в tasks.md. */
  const sliceCountOf = (specDir) => {
    const file = path.join(specDir, 'tasks.md')
    if (!existsSync(file)) return 0
    try {
      return parseSlices(readFileSync(file, 'utf8')).slices.length
    } catch {
      return 0
    }
  }

  /** Мелкая правка: маркер `Mode: quick` в спеке. */
  const quickOf = (specDir) => {
    try {
      return /^- \*\*Mode:\*\*\s*quick/mi.test(readFileSync(path.join(specDir, 'functional-spec.md'), 'utf8'))
    } catch {
      return false
    }
  }

  /** Снимок всех спек каталога (read-only): стадии списка и диагностики. */
  const listStatus = (workspace) => listSnapshots(workspace, config)

  /** Снимок активной спеки по указателю состояния (read-only). */
  const activeSnapshot = async (workspace, state) => {
    if (typeof state?.spec !== 'string' || state.spec === '') return undefined
    const result = await getSnapshot(workspace, state.spec, config)
    return result.snapshot ?? undefined
  }

  return {
    ctx,
    config,
    stageFor,
    inspectStatus,
    relativeSpecPath,
    specDirOf,
    eventsOfSession,
    sessionInfoOf,
    sessionNameFor,
    askUser,
    resolveSession,
    stateFileOf,
    stageLabel,
    nextFor,
    progressOf,
    specStatusAt,
    sliceCountOf,
    quickOf,
    listStatus,
    activeSnapshot,
  }
}

/** Read-only аналог readSessionState: сливает указатель и state.json в памяти. */
export async function mergeSessionStateInMemory(workspace, config, sessionId, sessionCreatedAt) {
  if (!sessionId) return readState(workspace, config.stateFile)
  const ownRel = path.relative(workspace, sessionStatePath(workspace, sessionId)).split(path.sep).join('/')
  const own = await readState(workspace, ownRel)
  // Новая сессия без своего файла не наследует чужую спеку из общего state.
  if (Object.keys(own).length === 0) return sharedStateInMemory(workspace, config, sessionId, sessionCreatedAt)
  const specDir = specDirOfState(workspace, config, own.spec)
  if (specDir === undefined) return own
  const saved = await readRawSpecState(specDir)
  // Рабочие поля спеки не теряют approvedAt/acceptedAt/стадию; сырой
  // state.json без нормализации сохраняет неизвестную стадию явно.
  const merged = { ...own, ...saved }
  // Неизвестная стадия в state.json спеки не нормализуется в draft: снимок
  // должен честно показать unknown (AC-020).
  const rawStage = typeof saved?.stage === 'string' ? saved.stage.trim() : ''
  const unknownStage = rawStage !== '' && !STAGES.includes(rawStage) && !Object.hasOwn(STAGE_MIGRATION, rawStage)
  if (hasWorkingState(saved)) return unknownStage ? merged : normalizeState(merged)
  if (hasWorkingState(own)) {
    const patch = { ...saved, ...own }
    delete patch.spec
    delete patch.session
    const out = { ...own, ...patch, ...saved }
    return unknownStage ? out : normalizeState(out)
  }
  return merged
}

/** Сырой state.json спеки без нормализации стадии (неизвестная видна как есть). */
async function readRawSpecState(specDir) {
  const file = path.join(specDir, 'state.json')
  if (!existsSync(file)) return {}
  try {
    const text = await readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Общий state для сессии без своего файла: владелец и время создания (чтение). */
async function sharedStateInMemory(workspace, config, sessionId, sessionCreatedAt) {
  const shared = await readState(workspace, config.stateFile)
  const owner = typeof shared?.session?.id === 'string' ? shared.session.id : ''
  if (owner !== '') return owner === sessionId ? shared : {}
  const sessionsDir = path.resolve(workspace, '.dspec', 'sessions')
  try {
    const names = await readdir(sessionsDir)
    if (names.some((name) => name.endsWith('.json'))) return {}
  } catch {
    // каталога сессий нет — возможна старая установка с одним state
  }
  const created = Number(sessionCreatedAt)
  if (Number.isFinite(created) && created > 0 && Object.keys(shared).length > 0) {
    let legacyTime = Date.parse(String(shared.createdAt ?? ''))
    if (!Number.isFinite(legacyTime)) {
      try {
        legacyTime = (await stat(path.resolve(workspace, config.stateFile))).mtimeMs
      } catch {
        legacyTime = NaN
      }
    }
    if (Number.isFinite(legacyTime) && legacyTime < created) return {}
  }
  return shared
}

/** Каталог спеки по полю spec состояния (как в spec-state.js). */
function specDirOfState(workspace, config, spec) {
  if (typeof spec !== 'string' || spec === '') return undefined
  const dir = path.resolve(workspace, config.specsDir ?? 'context/spec', spec)
  return existsSync(dir) ? dir : undefined
}

/** Стадия каталога из того же read-only reader, что у панели и сервиса. */
async function stageOfSnapshot(specDir, root) {
  const dir = path.resolve(specDir)
  const specsRoot = path.resolve(root)
  const workspace = path.dirname(specsRoot)
  const result = await getSnapshot(workspace, path.basename(dir), { specsDir: path.basename(specsRoot) })
  return result.snapshot?.stage ?? 'unknown'
}
