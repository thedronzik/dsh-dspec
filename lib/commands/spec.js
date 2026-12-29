/**
 * Команды работы со спекой: `/dspec new`, `/dspec quick`, свободный текст
 * (уточнение или новая спека), `/dspec accept` (гейт Г2).
 * Общий запуск этапа (build/verify) живёт здесь же: им пользуется только
 * команда workflow.
 *
 * Тексты ответов перенесены дословно: их сверяют существующие тесты и примеры.
 */

import { existsSync, readFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import path from 'node:path'

import {
  deriveStage,
  detachSessionState,
  readConfig,
  readSessionState,
  writeSessionState,
} from '../state.js'
import { checksFor } from '../router.js'
import { progress, reportStatuses } from '../checks.js'
import { projectFileRel } from '../project.js'
import { acceptanceNote, gateChoice, gateQuestions, manualTestsPrompt } from '../repair.js'
import { deliver } from '../deliver.js'
import { buildFixMessage } from '../fix-message.js'
import { approvalIsStale, missingAcceptArtifacts, nextCrId } from '../approval.js'
import { repairFlow } from './repair.js'
import { effectiveVerbosityOf } from '../settings-scope.js'
import { ensureProjectMap } from '../project-map-sync.js'
import { readExecutionPlan } from '../execution-plan.js'
import { runChecks, renderChecks } from '../check-runner.js'
import { grantCheckExecution, sessionIdOfAgent } from '../plan-guard.js'

// Общий запуск этапа вынесен: им пользуются build, plan и new.
export { runStage } from '../run-stage.js'

// Команда создания живёт в отдельном модуле: `spec.js` уже на пределе 400 строк.
export { createSpecCommand } from './new.js'
export { continueCommand, entryCommand, switchCommand } from './entry.js'

/** `/dspec detach`: отвязать сессию от спеки, не удаляя спеку. */
export async function detachCommand(commandContext, { workspace, session }) {
  const { config } = commandContext
  const state = await readSessionState(workspace, config, session.id, session.createdAt)
  if (typeof state.spec !== 'string' || state.spec === '') {
    return { kind: 'error', text: 'Нет активной спеки: сессия уже отвязана.' }
  }
  const name = session.name || state.session?.name || ''
  await detachSessionState(workspace, config, session.id, name)
  return {
    kind: 'success',
    text: `Сессия отвязана от спеки ${state.spec}. Спека и артефакты сохранены; продолжить её можно в новом чате: /dspec continue ${state.spec}.`,
  }
}
/** `/dspec accept [force]`: гейт Г2 и закрытие спеки. */
export async function acceptCommand(commandContext, invocation, { workspace, session, rest }) {
  const { config, specDirOf, stageFor, relativeSpecPath, askUser, quickOf } = commandContext
  const state = await readSessionState(workspace, config, session.id, session.createdAt)
  if (state.spec === undefined) return { kind: 'error', text: 'Нет активной спеки. Продолжить существующую: /dspec continue <id>.' }
  const specDir = specDirOf(workspace, config.specsDir, state.spec)
  // quick живёт без tasks.md: приёмка не должна требовать его.
  const quick = quickOf(specDir)
  const missingArtifacts = missingAcceptArtifacts(specDir, { quick })
  if (missingArtifacts.length > 0) {
    return { kind: 'error', text: `${state.spec}: приёмка невозможна — нет ${missingArtifacts.join(', ')}. Сначала /dspec build.` }
  }
  const stage = stageFor(specDir, state)
  if (stage === 'review') {
    // FR-002: приёмка закрывает именно одобренный объём; стадия берётся
    // вычисленная, а не сохранённая, иначе `ready` обошло бы отпечаток.
    if (await approvalIsStale(specDir, { ...state, stage })) {
      return {
        kind: 'error',
        text: `${state.spec}: одобрение устарело — артефакты менялись после Г1, приёмка не открыта. Сначала /dspec build. Стадия: ${stage}.`,
      }
    }
    const localConfig = await readConfig(workspace, config.configFile, config)
    // Перед Г2 карта отражает итоговое дерево; stage и approval она не меняет.
    const mapResult = ensureProjectMap(workspace, { config: localConfig, quick })
    // Финальный полный прогон утверждённого контракта на итоговом дереве,
    // независимо от промежуточных попаданий в кеш.
    if (localConfig.checkTools !== false) {
      const parsedPlan = readExecutionPlan(specDir, readFileSync(path.join(specDir, 'functional-spec.md'), 'utf8'))
      if (parsedPlan.exists && !parsedPlan.ok) {
        return { kind: 'error', text: `Гейт Г2 не открыт (${state.spec}): execution-plan.json не проходит проверку: ${parsedPlan.problems.join('; ')}. Сначала /dspec build.` }
      }
      if (parsedPlan.exists && Array.isArray(parsedPlan.plan?.checks) && parsedPlan.plan.checks.length > 0) {
        const sessionId = sessionIdOfAgent(invocation?.agent)
        const release = grantCheckExecution(sessionId, {})
        let checkResult
        try {
          checkResult = await runChecks({
            ctx: { tools: commandContext.tools ?? commandContext.ctx?.tools },
            agent: invocation?.agent,
            workspace,
            specDir,
            plan: parsedPlan.plan,
            specText: readFileSync(path.join(specDir, 'functional-spec.md'), 'utf8'),
            ids: undefined,
            config: localConfig,
            sessionId,
            force: true,
            signal: invocation?.signal,
            callPrefix: '',
          })
        } finally {
          release()
        }
        if (checkResult.ok !== true) {
          return { kind: 'error', text: `Гейт Г2 не открыт (${state.spec}): финальный прогон проверок не пройден.\n${renderChecks(checkResult)}` }
        }
      }
    }
    const checks = await checksFor(specDir, { requireEvidence: localConfig.evidence !== 'off', quick })
    const problems = [...checks.report.problems, ...checks.coverage.problems]
    if (problems.length > 0) {
      return repairFlow(commandContext, invocation, {
        specDirRel: relativeSpecPath(workspace, specDir),
        problems,
        command: '/dspec accept',
        files: 'verification-report.md',
        verbosity: await effectiveVerbosityOf(workspace, config, specDir, localConfig),
        hint: 'Таблица AC-статусов: | FR | AC | Проверка | Доказательство | Статус |. Работу переделывать не нужно.',
      })
    }
    // Отчёт с FAIL/NOT TESTED закрывает спеку только явным подтверждением.
    const statuses = reportStatuses(readFileSync(path.join(specDir, 'verification-report.md'), 'utf8'))
    const open = [
      ...statuses.fail.map((ac) => `${ac}: FAIL`),
      ...statuses.notTested.map((ac) => `${ac}: NOT TESTED`),
    ]
    const forced = /\b(force|с замечаниями)\b/i.test(rest)
    if (open.length > 0 && !forced) {
      const list = [
        `Гейт Г2 не открыт (${state.spec}): в отчёте есть незакрытые AC:`,
        ...open.map((line) => `- ${line}`),
      ]
      const result = await askUser(invocation, gateQuestions())
      const choice = gateChoice(result)
      if (choice === 'manual') {
        const sent = await deliver(invocation, manualTestsPrompt({
          specDir: relativeSpecPath(workspace, specDir),
          open,
        }))
        return {
          kind: 'success',
          text: sent
            ? [...list, '', 'Модель задаст вопросы по каждому AC и обновит отчёт. После этого — /dspec accept.'].join('\n')
            : [...list, '', 'Модель недоступна: проверьте AC вручную и обновите verification-report.md.'].join('\n'),
        }
      }
      if (choice === 'build') {
        return { kind: 'error', text: [...list, '', 'Возврат к работам: /dspec build.'].join('\n') }
      }
      if (choice !== 'accept') {
        // Отмена или недоступный диалог: подсказка с тремя вариантами.
        return {
          kind: 'error',
          text: [...list, '', 'Дальше: /dspec accept — выбрать «провести ручные проверки»; /dspec accept force — принять с замечаниями; /dspec build — вернуться к работам.'].join('\n'),
        }
      }
      // «Принять с замечаниями» — идём дальше и оставляем след в отчёте.
      await appendFile(path.join(specDir, 'verification-report.md'), acceptanceNote(open))
    } else if (open.length > 0) {
      // Явный /dspec accept force тоже фиксирует замечания в отчёте.
      await appendFile(path.join(specDir, 'verification-report.md'), acceptanceNote(open))
    }
    // Приёмка пишет только state.json (FR-001 спеки 026): stage done,
    // acceptedAt и долг незакрытых AC (чтобы release.js не выпустил версию
    // «принято с замечаниями»). Markdown не переписывается — отпечаток Г1 тот же.
    const acceptanceDebt = open.length > 0 ? open : null
    await writeSessionState(workspace, config, session.id, session.name, {
      ...state,
      stage: 'done',
      acceptedAt: new Date().toISOString(),
      acceptanceDebt,
    })
    const projectNote = mapResult?.projectRefreshNeeded === true
      ? ' Изменились стек или команды проекта — обновите PROJECT.md: /dspec project refresh.'
      : ''
    return { kind: 'success', text: `Гейт Г2 открыт (${state.spec}). Спека закрыта. Отвязать сессию — /dspec detach.${projectNote}` }
  }
  const tasksFile = path.join(specDir, 'tasks.md')
  const openTask = existsSync(tasksFile) ? progress(readFileSync(tasksFile, 'utf8')).currentTask : null
  return {
    kind: 'error',
    text: openTask === null
      ? `/dspec accept принимает результат только на стадии review (сейчас ${stage}). Довести работу до проверки — /dspec build.`
      : `Не закрыта задача ${openTask}: если проверку может выполнить только человек, отметьте её \`[-]\` — «перенесено на приёмку», и стадия перестанет упираться в неё. Иначе доведите работу в /dspec build.`,
  }
}

/** `/dspec <замечание>`: CR, пометка отчёта устаревшим и промпт этапа fix. */
export async function fixCommand(commandContext, invocation, { workspace, session, rest }) {
  const { config, specDirOf, stageFor, relativeSpecPath } = commandContext
  const note = rest.trim()
  if (note === '') return { kind: 'error', text: 'Опишите замечание обычным текстом: /dspec <что изменить>' }
  const state = await readSessionState(workspace, config, session.id, session.createdAt)
  if (state.spec === undefined) return { kind: 'error', text: 'Нет активной спеки. Продолжить существующую: /dspec continue <id>.' }
  const specDir = specDirOf(workspace, config.specsDir, state.spec)
  if (!existsSync(specDir)) return { kind: 'error', text: `Каталог спеки не найден: ${state.spec}` }

  const stage = stageFor(specDir, state)
  // Замечание после работ или приёмки возвращает спеку к Г1: AC-003 спеки 026
  // требует stage: ready в state.json; производная стадия по файлам при этом
  // остаётся draft, пока артефакты не пройдут проверки.
  const reopen = new Set(['working', 'review', 'done'])
  const nextStage = reopen.has(stage) ? 'ready' : stage
  // Отчёт относится к прошлому объёму: помечаем устаревшим, но не удаляем —
  // verify перезапишет файл, а стадия опирается на свежий.
  const staleReportAt = reopen.has(stage) ? new Date().toISOString() : ''
  const crId = nextCrId(state)
  const cr = [
    ...(Array.isArray(state.cr) ? state.cr : []),
    { id: crId, text: note, at: new Date().toISOString() },
  ]
  const nextState = {
    ...state,
    stage: nextStage,
    cr,
    ...(staleReportAt === '' ? {} : { reportStaleAt: staleReportAt }),
    // После правки одобрение недействительно: впереди снова Г1. `null` —
    // явное удаление: состояние пишется слиянием, и поля вернулись бы.
    // Спека 026 (AC-003): сбрасываются approvalHash, acceptedAt и долг приёмки;
    // markdown статусом не переписывается.
    ...(reopen.has(stage) ? { approvalHash: null, acceptedAt: null, acceptanceDebt: null } : {}),
  }
  await writeSessionState(workspace, config, session.id, session.name, nextState)

  const message = await buildFixMessage({
    specDir: relativeSpecPath(workspace, specDir),
    specsDir: config.specsDir,
    crId,
    note,
    projectPath: projectFileRel(workspace, config),
    verbosity: await effectiveVerbosityOf(workspace, config, specDir),
  })
  const sent = await deliver(invocation, message)
  // Стадия после записи — снова по файлам, а не по слову в команде (FR-003).
  const nowStage = deriveStage(specDir, nextState)
  const stageText = reopen.has(stage)
    ? `стадия ${nowStage}: после правки снова понадобится одобрение`
    : `стадия ${nowStage}`
  return {
    kind: 'success',
    text: sent
      ? `${crId} принят (${state.spec}, ${stageText}). Промпт этапа fix отправлен модели.`
      : `${crId} записан (${state.spec}, ${stageText}). Отправьте модели вручную: «выполняй этап fix».`,
  }
}
