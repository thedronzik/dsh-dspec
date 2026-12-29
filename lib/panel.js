/**
 * Панель dspec в web-клиенте: снимок состояния спеки и маршруты `/dspec/api`.
 * `GET` — только чтение: без диалогов и записи. Ключи json и их значения не
 * меняются: их разбирает `client.js`; поле `settings` добавлено спекой 018.
 * Снимок отдаёт стадию и не содержит поля статуса (AC-003, спека 026):
 * стадию и решение об приёмке даёт `state.json`, строка `Status:` из
 * markdown читается только как legacy-признак `Status: Completed`.
 * `POST` с `{ sessionId, opinions }` — переключатель режима обсуждения активной
 * спеки (FR-004): пишет только `opinions` в `state.json` спеки этой сессии
 * (FR-006), отвечает новым снимком.
 *
 * `settings` — действующие настройки (спека 018, FR-001): приоритет «спека →
 * `.dspec/config.json` → дефолт плагина», у каждого ключа область `scope`.
 * Попап пишет их командой `/dspec settings`, а не вторым парсером запросов.
 */

import path from 'node:path'
import { existsSync } from 'node:fs'

import { listSpecs, readConfig, readState, sessionStatePath, setSpecOpinions, specFiles } from './state.js'
import { mergeSessionStateInMemory } from './commands/context.js'
import { settingsItem, statusPayload } from './status-ui.js'
import { opinionsSnapshot } from './discuss.js'
import { readEffectiveSettings, readSettingsLayers } from './settings-scope.js'
import { getSnapshot, listSnapshots } from './status-reader.js'
import { draftReasonOf, panelWarningLines, projectLineOf } from './panel-facts.js'

/** Предел тела POST: переключатель шлёт несколько десятков байт. */
const BODY_LIMIT = 4096
/** Поле режима в теле POST и его допустимые значения. */
const OPINIONS_FIELD = 'opinions'
const OPINIONS_VALUES = ['on', 'off', 'auto']

/**
 * Список спек для панели: незавершённые по убыванию номера, затем последняя
 * завершённая (тоже по номеру). Чистая функция: без fs, чтобы проверять в тестах.
 */
export function orderSpecs(entries) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry !== null && typeof entry === 'object')
    .filter((entry) => String(entry.id ?? '').trim() !== '')
  const idOf = (entry) => {
    const value = Number.parseInt(String(entry.id), 10)
    return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
  }
  const descending = (a, b) => idOf(b) - idOf(a) || String(a.id).localeCompare(String(b.id))
  const unfinished = list.filter((entry) => entry.done !== true).sort(descending)
  const completed = list.filter((entry) => entry.done === true).sort(descending)
  return completed.length === 0 ? unfinished : [...unfinished, completed[0]]
}

/**
 * Допустимые действия попапа для текущей спеки. Считает host по тем же
 * гейтам и свежести отчёта, чтобы клиент не предлагал невалидную стадию.
 */
export function actionSetFor({ stage = 'draft', report = '', reportStatuses = {} } = {}) {
  if (stage === 'unknown' || stage === '') return { primary: null, available: ['status'] }
  const open = [
    ...(Array.isArray(reportStatuses.fail) ? reportStatuses.fail : []),
    ...(Array.isArray(reportStatuses.notTested) ? reportStatuses.notTested : []),
  ]
  const available = []
  let primary = null
  if (stage === 'draft') {
    primary = 'plan'
  } else if (stage === 'ready' || stage === 'working') {
    primary = 'build'
  } else if (stage === 'review') {
    if (report !== '' && open.length === 0) primary = 'accept'
    else primary = report === '' ? 'status' : 'report'
  }
  if (primary === 'plan' || primary === 'build' || primary === 'accept') available.push(primary)
  available.push('status')
  if (report !== '') available.push('report')
  if (stage === 'done') available.push('finish')
  return { primary, available }
}

/**
 * Снимок для панели и маршрут `/dspec/api`.
 *
 * @param {{ ctx: object, commandContext: object }} input
 * @returns {{ panelPayload: (workspace: string, sessionId: string) => Promise<object> }}
 */
export function createPanel({ ctx, commandContext }) {
  const { config, stageFor, nextFor, progressOf, eventsOfSession, sessionInfoOf } = commandContext

  /**
   * Живой агент по id сессии: нужен панели, чтобы взять рабочий каталог,
   * имя сессии и последнюю команду. Холодная сессия даёт undefined.
   */
  const agentForSession = (sessionId) => {    if (sessionId === '') return undefined
    try {
      return ctx.get?.('agents')?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  /** Рабочий каталог сессии: заголовок агента, затем каталог по умолчанию. */
  const workspaceOfSession = (sessionId) => {
    const cwd = agentForSession(sessionId)?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
    try {
      const directory = ctx.get?.('workingDirectory')?.defaultDirectory
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // сервис недоступен — остаётся каталог процесса
    }
    return process.cwd()
  }

  /** Последняя команда журнала: полный текст, без обрезки. */
  const lastCommandOf = (agent) => {
    const events = eventsOfSession(agent?.session)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'command/run') continue
      const command = typeof event.data?.name === 'string' && event.data.name !== '' ? event.data.name : 'dspec'
      // rawInput включает разделитель: убираем только ведущие пробелы, остальное — дословно.
      const args = typeof event.data?.args === 'string' ? event.data.args.replace(/^\s+/u, '') : ''
      return `/${command}${args === '' ? '' : ` ${args}`}`.trim()
    }
    return ''
  }

  /** Имя сессии для панели: заголовок из projection, если полей сессии нет. */
  const sessionTitleOf = (agent) => {
    const base = sessionInfoOf({ agent }).name
    if (base !== '') return base
    const session = agent?.session
    if (session === undefined) return ''
    try {
      const projections = ctx.get?.('sessionProjections')
      const title = projections?.snapshot?.(session, ['title'])?.values?.title
      if (typeof title === 'string' && title.trim() !== '') return title.trim()
    } catch {
      // проекции недоступны — остаётся пустое имя
    }
    return ''
  }

  /**
   * Снимок панели: только чтение, без диалогов и записи.
   * Кеша между вызовами нет: состояние сессии и каталог спек читаются заново
   * на каждый запрос, поэтому после переключения снимок сразу новый.
   */

  // Панель GET — только чтение: состояние сессии/спеки сливается в памяти, без
  // записи миграции; сырой state.json сохраняет неизвестную стадию явно.
  const stateOfSession = async (workspace, sessionId) => (sessionId === ''
    ? await readState(workspace, config.stateFile)
    : await mergeSessionStateInMemory(workspace, config, sessionId, agentForSession(sessionId)?.session?.header?.createdAt))

  /**
   * Действующие настройки (спека 018): спека → `.dspec/config.json` → дефолт.
   * Без активной спеки её слой пуст — снимок не падает, значения общие.
   * Конфиг передаётся уже прочитанным: второй раз файл не читается.
   * Форму пункта держит `settingsItem` (спека 025): группа, описание,
   * допустимые значения и место хранения — у каждого ключа (`status-ui.js`).
   */
  const settingsOf = async (workspace, localConfig, specDir) => {
    const layers = await readSettingsLayers(workspace, config, specDir, localConfig)
    return readEffectiveSettings(layers).map(settingsItem)
  }

  const panelPayload = async (workspace, sessionId) => {
    const agent = agentForSession(sessionId)
    const titleName = sessionTitleOf(agent)
    const lastCommand = lastCommandOf(agent)
    const root = path.resolve(workspace, config.specsDir)
    const specs = await listSpecs(root)
    const state = await stateOfSession(workspace, sessionId)
    const localConfig = await readConfig(workspace, config.configFile, config)
    // Общий вычислитель снимков: список и активная спека — одни и те же
    // структуры, что у сервиса dspecStatus и `/dspec status` (FR-001).
    const snapshots = await listSnapshots(workspace, config)
    const panelSpecs = orderSpecs(snapshots.items.map((item) => {
      const stage = item.stage
      return {
        id: item.id,
        topic: item.topic,
        stage,
        done: stage === 'done',
      }
    }))
    // Заголовок DSH может быть пустым (новая сессия) — тогда имя из состояния dspec.
    const storedName = typeof state.session?.name === 'string' ? state.session.name.trim() : ''
    const sessionName = titleName !== '' ? titleName : storedName
    const active = specs.find((spec) => spec.dir === state.spec)
    const activeSnap = active === undefined ? undefined : await getSnapshot(workspace, active.dir, config)
    // Активная спека есть — настройки читаются вместе с её `state.json`.
    const specDir = active === undefined ? undefined : path.join(root, active.dir)
    const settings = await settingsOf(workspace, localConfig, specDir)
    const opinions = opinionsSnapshot(state, localConfig)

    // Панель не должна мешать работе: любая беда — это поле warnings, а не отказ.
    if (active === undefined) {
      return {
        ...statusPayload({
          spec: '',
          stage: 'draft',
          next: '/dspec new <тема>',
          sessionName,
          lastCommand,
          warnings: ['нет активной спеки'],
        }),
        ...opinions,
        // Без спеки — общие значения: всё, что ниже, из `.dspec/config.json`.
        settings,
        specs: panelSpecs,
        actions: { primary: null, available: [] },
      }
    }

    const snap = activeSnap?.snapshot
    const stage = snap.stage
    const next = { step: snap.nextStep, text: snap.nextText }
    const reportRel = snap.report.path ?? ''
    const freshReport = snap.report.fresh
    const openStatuses = freshReport && stage !== 'done'
      ? snap.report.statuses
      : { fail: [], notTested: [] }
    const warnings = panelWarningLines(snap)
    const projectLine = projectLineOf(snap)
    return {
      ...statusPayload({
        spec: active.dir,
        topic: snap.topic,
        stage,
        next: snap.nextCommand,
        checks: stage === 'draft' ? draftReasonOf({ ...specFiles(specDir, state), hasOpenQuestions: (snap.openQuestions ?? []).some((question) => question.source === 'needs-clarification') }) : '',
        progress: snap.progress,
        gates: snap.gates,
        project: projectLine,
        sessionName,
        source: state.task?.url ?? state.source ?? '',
        lastCommand,
        report: freshReport ? reportRel : '',
        reportStatuses: openStatuses,
        warnings,
        preserveUnknown: true,
      }),
      ...opinions,
      settings,
      specs: panelSpecs,
      actions: actionSetFor({
        stage,
        report: freshReport ? reportRel : '',
        reportStatuses: openStatuses,
      }),
    }
  }

  /** Тело POST целиком: чанки собираются вручную, без express (предел — BODY_LIMIT). */
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        reject(new Error('body-too-large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  /**
   * Разбор тела POST: `{ sessionId, opinions }` — только два поля, ничего
   * лишнего; `opinions` — `on` или `off` (логические значения — для совместимости).
   * `sessionId` обязателен и непуст (FR-006): без него переключатель писал бы
   * режим в общий `.dspec/state.json` или в спеку чужой сессии.
   * @returns {{ ok: true, sessionId: string, opinions: boolean } | { ok: false, error: string }}
   */
  const parseBody = (text) => {
    let body
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, error: 'invalid-json' }
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'invalid-body' }
    const extra = Object.keys(body).filter((key) => key !== 'sessionId' && key !== OPINIONS_FIELD)
    if (extra.length > 0) return { ok: false, error: 'unknown-field', allowed: ['sessionId', OPINIONS_FIELD] }
    const sessionId = body.sessionId ?? ''
    if (typeof sessionId !== 'string') return { ok: false, error: 'invalid-sessionId' }
    // Сначала значение режима: ошибка `opinions` остаётся той же, что и раньше,
    // а обязательность id сессии проверяется уже на валидном теле.
    const value = body[OPINIONS_FIELD]
    if (value !== true && value !== false && value !== 'on' && value !== 'off') {
      return { ok: false, error: 'invalid-opinions', allowed: OPINIONS_VALUES }
    }
    // FR-006: без id сессии режим ушёл бы в общий `.dspec/state.json` или
    // в спеку чужой сессии — такой запрос не принимается вовсе.
    if (sessionId.trim() === '') return { ok: false, error: 'missing-sessionId' }
    return { ok: true, sessionId, opinions: value === true || value === 'on' }
  }

  // Панель в web-клиенте читает этот маршрут; без webServer (CLI/TUI) он просто не нужен.
  const register = (scope) => {
    const sendJson = (res, status, body) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    }
    const route = {
      kind: 'exact',
      path: '/dspec/api',
      handler: async (req, res) => {
        const method = req.method ?? 'GET'
        if (method !== 'GET' && method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        try {
          if (method === 'POST') {
            const parsed = parseBody(await readBody(req))
            if (!parsed.ok) {
              sendJson(res, 400, { ok: false, error: parsed.error, ...(parsed.allowed === undefined ? {} : { allowed: parsed.allowed }) })
              return
            }
            const workspace = workspaceOfSession(parsed.sessionId)
            // FR-006: пишем только в спеку этой сессии. Её указатель
            // `.dspec/sessions/<id>.json` — единственный адресат: без него
            // `readSessionState` откатился бы к общему `.dspec/state.json`.
            if (!existsSync(sessionStatePath(workspace, parsed.sessionId))) {
              sendJson(res, 400, { ok: false, error: 'no-active-spec', reason: 'unknown-session' })
              return
            }
            const state = await stateOfSession(workspace, parsed.sessionId)
            const saved = await setSpecOpinions({
              workspace,
              config,
              sessionId: parsed.sessionId,
              // Имя сессии не перезаписывается: переключатель пишет только режим.
              sessionName: typeof state.session?.name === 'string' ? state.session.name : '',
              state,
              options: { [OPINIONS_FIELD]: parsed.opinions },
            })
            if (!saved.ok) {
              sendJson(res, 400, { ok: false, error: saved.error })
              return
            }
            sendJson(res, 200, { ok: true, payload: await panelPayload(workspace, parsed.sessionId) })
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const workspace = workspaceOfSession(sessionId)
          sendJson(res, 200, { ok: true, payload: await panelPayload(workspace, sessionId) })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'status-failed', message: String(error) })
        }
      },
    }
    scope.effect(() => scope.webServer.register(route), 'dspec: panel status route')
  }

  return { panelPayload, register }
}
