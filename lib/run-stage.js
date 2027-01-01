/**
 * Отправка модели промпта внутреннего этапа: plan / build / verify / opinion.
 *
 * Вынесено из `commands/spec.js`, чтобы команда создания (`new`) и команда
 * `plan` собирали сообщение теми же руками, что `build`, а не дублировали
 * настройки, цитату и блок «Чего не хватает».
 */

import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { readConfig, readSessionState, reportIsFresh, specFiles } from './state.js'
import { checksFor, specGaps } from './router.js'
import { buildStageMessage, specTopic } from './stage-message.js'
import { checkProjectText, projectBudget, projectFileRel, projectReport, projectState } from './project.js'
import { formatSpecQuote, gatesFor } from './status-ui.js'
import { deliver } from './deliver.js'
import { effectiveOpinions } from './opinions.js'
import { approvalIsStale, completedMismatchWarning, pickBatching, pickMaxSubagents } from './approval.js'
import { effectiveVerbosityOf } from './settings-scope.js'
import { stepCommand } from './commands/status.js'
import { reportStatuses } from './checks.js'
import { clearProjectRefresh, grantProjectRefresh } from './plan-guard.js'
import { ensureProjectMap } from './project-map-sync.js'
import { claimPluginRetry, rememberStagePhase, recordTelemetry } from './telemetry.js'
import { chooseDepth, depthTargets } from './depth.js'
import { reviewDecision } from './review-risk.js'
import { allocateReview, filesFromTasks, issueReviewPermit, writeReviewPack } from './review-ledger.js'
import { buildFeatureCard } from './feature-card.js'
import { artifactBudgetWarnings } from './artifact-budgets.js'
import { effectiveSettingOf } from './settings-scope.js'

/** Текст спеки для решения об обсуждении; нет файла — пустая строка. */
async function specTextOf(specDir) {
  try {
    return await readFile(path.join(specDir, 'functional-spec.md'), 'utf8')
  } catch {
    return ''
  }
}

/** Чего не хватает для плана: блок только у этапа plan. */
const runStageGaps = (stage, workspace, specDir, state) =>
  (stage === 'plan' ? specGaps(specFiles(path.resolve(workspace, specDir), state)) : undefined)

/** Проблемы проверок артефактов с префиксом файла: только провалившиеся. */
async function checkErrors(specDir, requireEvidence, quick = false) {
  const checks = await checksFor(specDir, { requireEvidence, quick })
  const files = { spec: 'functional-spec.md', tasks: 'tasks.md', report: 'verification-report.md', coverage: 'verification-report.md' }
  return Object.entries(files).flatMap(([name, file]) => (checks[name]?.ok === false
    ? (checks[name].problems ?? []).map((problem) => `${file}: ${problem}`)
    : []))
}

/** Причины для строки `errors` цитаты: проверки и предупреждения, не больше пяти. */
async function quoteErrors(specDir, requireEvidence, warnings, quick = false) {
  const reasons = [...await checkErrors(specDir, requireEvidence, quick), ...warnings]
  const out = reasons.map((reason) => String(reason ?? '').replace(/\s+/gu, ' ').trim()).filter((text) => text !== '')
  return [...new Set(out)].slice(0, 5)
}

/**
 * Отправить модели промпт внутреннего шага. `note` — замечание `/dspec plan`.
 * @returns {Promise<boolean>} доставлено ли сообщение.
 */
export async function runStage(commandContext, invocation, { workspace, stage, specDir, specsDir, quick: quickFlag, note = '' }) {
  const { config, stageFor, nextFor, resolveSession, relativeSpecPath, quickOf, sliceCountOf } = commandContext
  const topic = await specTopic(specDir, path.basename(specDir))
  const localConfig = await readConfig(workspace, config.configFile, config)
  const session = await resolveSession(invocation, workspace)
  const state = session === undefined ? {} : await readSessionState(workspace, config, session.id, session.createdAt)
  const specStage = stageFor(specDir, state ?? {})
  const step = nextFor(specDir, specStage)
  const quick = quickFlag === true || state.mode === 'quick' || quickOf(specDir) || specFiles(specDir).quick
  const warnings = []
  let mapResult
  if (stage === 'plan' && !quick) {
    mapResult = ensureProjectMap(workspace, { config: localConfig, quick: false })
    if (mapResult.error && mapResult.error !== '') warnings.push(`проектная карта: ${mapResult.error}`)
    if (mapResult.projectRefreshNeeded === true) warnings.push('изменились стек или команды проекта — обновите PROJECT.md: /dspec project refresh')
  }
  if (await approvalIsStale(specDir, state)) {
    warnings.push('одобрение устарело: артефакты менялись после рабочей стадии — нужен /dspec build')
  }
  const mismatch = completedMismatchWarning(state, specDir)
  if (mismatch !== '') warnings.push(mismatch)
  const project = projectState(workspace, config.specsDir, localConfig)
  const projectLine = projectReport(project).split('\n')[0]
  if (projectLine !== '') warnings.push(projectLine)
  // Карта может быть в бюджете, но содержать продуктовые поля или нестабильные
  // данные: планирование показывает это как диагностику и предлагает refresh.
  if (project.exists) {
    try {
      const projectProblems = checkProjectText(readFileSync(project.path, 'utf8'), projectBudget(localConfig))
      if (projectProblems.length > 0) {
        warnings.push(`PROJECT.md не соответствует правилам: ${projectProblems.join('; ')} — /dspec project refresh.`)
      }
    } catch {
      // Нечитаемый файл уже отражён в projectReport уровнем unknown.
    }
  }
  for (const budgetWarning of await artifactBudgetWarnings(specDir, relativeSpecPath(workspace, specDir), localConfig)) {
    warnings.push(budgetWarning.message)
  }
  const requestText = await readFile(path.join(specDir, 'request.md'), 'utf8').catch(() => topic)
  const depthSetting = String(await effectiveSettingOf(workspace, config, specDir, localConfig, 'depth', localConfig.depth ?? 'auto')).toLowerCase()
  const depthChoice = chooseDepth({ configured: depthSetting, requestText })
  const reviewRisk = String(await effectiveSettingOf(workspace, config, specDir, localConfig, 'reviewRisk', localConfig.reviewRisk ?? 'auto')).toLowerCase()
  const specText = await specTextOf(specDir)
  const tasksText = await readFile(path.join(specDir, 'tasks.md'), 'utf8').catch(() => '')
  const textForRisk = `${specText}\n${tasksText}`
  let review = reviewDecision({
    review: localConfig.review ?? 'advisory',
    reviewRisk,
    reviewMinSlices: localConfig.reviewMinSlices,
    sliceCount: sliceCountOf(specDir),
    text: textForRisk,
  })
  let reviewPack = ''
  let reviewMarker = ''
  if (stage !== 'plan' && review.required) {
    try {
      const files = filesFromTasks(tasksText)
      const allocation = await allocateReview({
        workspace, specDir, sessionId: session?.id ?? '', reasons: [review.reason], files,
      })
      if (!allocation.allocated) {
        review = {
          ...review,
          required: false,
          reason: `${review.reason}; ревью уже выполнено ранее (${allocation.ledger.allocationId}), новый ревьюер не запускается`,
        }
      } else {
        issueReviewPermit(specDir, allocation.ledger.allocationId)
        reviewPack = await writeReviewPack({
          workspace, specDir, ledger: allocation.ledger, specText, files, reasons: [review.reason],
        })
        reviewMarker = `dspec-review:${path.basename(specDir)}`
        review = {
          ...review,
          reason: `${review.reason}; пакет: ${reviewPack}; маркер: ${reviewMarker}; один ревьюер на фичу`,
        }
      }
    } catch (error) {
      review = {
        ...review,
        required: false,
        reason: `ревью недоступно: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  const reasoningKey = stage === 'plan' ? 'reasoningPlan' : 'reasoningBuild'
  const reasoning = String(await effectiveSettingOf(workspace, config, specDir, localConfig, reasoningKey, localConfig[reasoningKey] ?? 'high'))
  const featureCard = stage === 'plan' ? '' : buildFeatureCard({
    specRel: relativeSpecPath(workspace, specDir),
    stage: specStage,
    topic,
    depth: depthChoice.depth,
    specText,
    tasksText,
  })
  const errors = await quoteErrors(specDir, localConfig.evidence !== 'off', warnings, quick)
  let reportOpen = { fail: [], notTested: [] }
  try {
    reportOpen = reportStatuses(await readFile(path.join(specDir, 'verification-report.md'), 'utf8'))
  } catch {
    // отчёта нет — предложение приёмки не меняется
  }
  const openLabels = [...reportOpen.fail, ...reportOpen.notTested.map((ac) => `${ac}: NOT TESTED`)]
  const openBlocked = specStage === 'review' && openLabels.length > 0
  const requestFile = existsSync(path.join(specDir, 'request.md'))
    ? relativeSpecPath(workspace, path.join(specDir, 'request.md'))
    : ''
  const message = await buildStageMessage({
    stage,
    specDir: relativeSpecPath(workspace, specDir),
    topic,
    requestFile,
    specsDir,
    workspace,
    projectPath: projectFileRel(workspace, localConfig),
    quick,
    batching: pickBatching(localConfig.batching, sliceCountOf(specDir)),
    reviewMinSlices: localConfig.reviewMinSlices,
    slicesPerRun: localConfig.slicesPerRun,
    maxSubagents: pickMaxSubagents(localConfig.maxSubagentsPerRun, tasksText),
    regressionSlice: localConfig.regressionSlice,
    review: localConfig.review,
    reviewRequired: review.required,
    reviewReason: review.reason,
    reviewPack,
    reviewMarker,
    depth: depthChoice.depth,
    depthReason: depthChoice.reason,
    featureCard,
    reasoning,
    crs: Array.isArray(state.cr) ? state.cr : [],
    specText,
    opinions: effectiveOpinions(state, localConfig),
    roles: localConfig.roles ?? 'auto',
    roleLenses: localConfig.roleLenses !== false,
    verbosity: await effectiveVerbosityOf(workspace, config, specDir, localConfig),
    gaps: runStageGaps(stage, workspace, specDir, state),
    note,
    specQuote: formatSpecQuote({
      spec: path.basename(specDir),
      stage: specStage,
      topic,
      next: openBlocked ? 'вернуть в работу: /dspec <замечание>' : stepCommand(step.step),
      action: openBlocked ? `⚠️ **Вернуть в работу:** исправить ${openLabels.join(', ')}` : step.text,
      errors,
      warnings,
      gates: gatesFor({ stage: specStage, state, hasFreshReport: reportIsFresh(specDir, state) }),
    }),
  })
  recordTelemetry(workspace, localConfig, {
    type: 'stage',
    stage,
    spec: path.basename(specDir),
    session: session?.id ?? '',
    depth: depthChoice.depth,
    reviewRequired: review.required,
    reviewMode: review.mode,
    reviewReason: review.reason,
  })
  rememberStagePhase({ session: session?.id ?? '', spec: path.basename(specDir), stage })
  // Первый plan создаёт отсутствующий PROJECT.md по SERVICE-правилу dspec.
  // Даём этому ходу ограниченное право только на контекст проекта; обычный
  // plan с существующей картой такого права не получает.
  const grantsProject = stage === 'plan' && session !== undefined && project.exists === false
  if (grantsProject) grantProjectRefresh(session.id)
  const sent = await deliver(invocation, message)
  if (sent && session !== undefined) {
    commandContext.emptyResponseGuard?.schedule(session.id, {
      retry: async () => {
        if (!claimPluginRetry(workspace, path.basename(specDir))) return false
        return deliver(invocation, message)
      },
      fail: () => deliver(invocation, `Этап ${stage} остановлен: пустой ответ модели, автоматический повтор уже использован. Проверьте модель и повторите /dspec ${stage}.`),
      record: (info) => recordTelemetry(workspace, localConfig, {
        type: 'retry',
        origin: 'plugin',
        kind: info.kind,
        action: info.action,
        attempts: info.attempts,
        spec: path.basename(specDir),
        session: session.id,
      }),
    })
  }
  if (grantsProject && !sent) clearProjectRefresh(session.id)
  return sent
}
