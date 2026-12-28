/**
 * `/dspec` без аргумента: статус, следующий шаг и подсказки «что можно сейчас».
 * Текст ответа прежний: строки списка, активной спеки, прогресса, оценки,
 * следующего шага, обсуждения, настроек, PROJECT.md и legacy-предупреждений
 * раскладываются из общего снимка, без пересчёта правил заново.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { parseSlices } from '../checks.js'
import { commandForStep } from '../router.js'
import { estimateRun } from '../approval.js'
import { effectiveOpinions, pickRoles } from '../opinions.js'
import { discussLine } from '../discuss.js'
import { projectReport } from '../project.js'
import { listSnapshots } from '../status-reader.js'

/** Что пользователь может сделать на текущей стадии. */
function actionsFor(stage) {
  const active = [
    '/dspec detach — отвязать сессию от активной спеки (спека остаётся)',
  ]
  const common = [
    '/dspec — статус',
    '/dspec new <тема|ТЗ> — новая спека',
    '/dspec quick <тема> — мелкая правка без техспеки и слайсов',
    '/dspec switch <id> — другая спека',
    '/dspec <текст> — уточнить/исправить эту спеку',
    '/dspec settings [k=v] — настройки',
    '/dspec discuss [off] — режим обсуждения этой спеки',
  ]
  const byStage = {
    draft: ['/dspec plan — дописать план: техрешение и задачи (FR-003 спеки 024)'],
    ready: ['/dspec build — проверки, одобрение объёма и запуск работ'],
    working: ['/dspec build — продолжить реализацию и проверку'],
    review: ['/dspec accept — принять результат и закрыть'],
    done: ['/dspec <замечание> — переоткрыть и поправить'],
  }
  return [...(byStage[stage] ?? []), ...(stage === undefined ? [] : active), ...common]
}

/** Явная команда для подсказки в статусе: шаг → стадия роутера (`commandForStep`). */
export function stepCommand(step) {
  return commandForStep(step)
}

/** Текст гейта: показывает, что проверять и чем одобрять. */
function gateText(step, dir) {
  return step === 'gate1'
    ? [
      `Гейт Г1 (${dir}): проверьте functional-spec.md, technical-considerations.md и tasks.md.`,
      'Если объём верный — /dspec build: он проверит артефакты, зафиксирует одобрение и начнёт работу.',
    ].join('\n')
    : [
      `Гейт Г2 (${dir}): проверьте verification-report.md, матрицу сверки и доказательства.`,
      'Если результат принимается — /dspec accept. Без ответа стадия не меняется.',
    ].join('\n')
}

/** Строка прогресса по снимку: слайсы, задачи и текущая задача. */
export function progressLineOf(snapshot) {
  const info = snapshot?.progress
  if (info === undefined || info === null) return undefined
  if ((info.slicesTotal ?? 0) === 0 && (info.tasksTotal ?? 0) === 0) return undefined
  const current = info.currentTask === '' ? '' : ` · сейчас ${info.currentTask}`
  return `Слайсы ${info.slicesDone}/${info.slicesTotal} · задачи ${info.tasksDone}/${info.tasksTotal}${current}`
}

/** Оценка `build` по текущим слайсам и AC: ориентир перед запуском. */
function estimateLine(specDir) {
  const tasks = existsSync(path.join(specDir, 'tasks.md'))
    ? readFileSync(path.join(specDir, 'tasks.md'), 'utf8')
    : ''
  const spec = existsSync(path.join(specDir, 'functional-spec.md'))
    ? readFileSync(path.join(specDir, 'functional-spec.md'), 'utf8')
    : ''
  const slices = parseSlices(tasks).slices.length
  const acs = new Set(spec.match(/\bAC-\d{3}\b/g) ?? []).size
  if (slices === 0 && acs === 0) return undefined
  const estimate = estimateRun({ slices, acs })
  return `Оценка build: ~${estimate.lowK}–${estimate.highK}k токенов (${slices} слайсов, ${acs} AC)`
}

/** Текст статуса по снимкам и состоянию сессии. */
function statusText(commandContext, info, snapshots) {
  const { config } = commandContext
  const snapshot = snapshots?.active ?? null
  if (info.specs.length === 0) {
    return 'Спек нет. Создать: /dspec new <тема или ссылка на ТЗ>'
  }
  const lines = [`Спеки в ${config.specsDir}:`]
  // Короткие имена стадий списка/активной (без скобочной подписи) — стадия
  // приходит из снимка, а не вычисляется здесь по файлам.
  const shortStage = (specDir) => {
    const item = snapshots?.byDir?.get(path.basename(specDir))
    return item?.stage ?? info.stages.get(path.basename(specDir)) ?? 'draft'
  }
  for (const spec of info.specs) {
    const stage = shortStage(path.join(info.root, spec.dir))
    lines.push(`${info.state.spec === spec.dir ? '*' : ' '} ${spec.dir} — ${stage}`)
  }
  if (info.active !== undefined && snapshot !== null) {
    // Подпись стадии (draft/ready со скобкой) — прежний текст: stageLabel
    // вычисляет её по тем же правилам, стадия и следующий шаг — из снимка.
    lines.push('', `Активная: ${info.active.dir} · стадия ${snapshot.stage === 'unknown' ? 'unknown' : commandContext.stageLabel(info.specDir, snapshot.stage)}`)
    const line = progressLineOf(snapshot)
    if (line !== undefined) lines.push(line)
    const estimate = estimateLine(info.specDir)
    if (estimate !== undefined) lines.push(estimate)
    lines.push(`Дальше: ${snapshot.nextText}`)
    // Режим обсуждения активной спеки: состояние сильнее настройки (AC-013).
    lines.push(discussLine(effectiveOpinions(info.state, info.localConfig), pickRoles(info.localConfig.roles)))
    lines.push(`Настройки: evidence=${info.localConfig.evidence} review=${info.localConfig.review}`)
    if (info.session?.id) lines.push(`Состояние: ${info.session.name || 'без имени'} · ${info.stateFile}`)
    // Сигнал о PROJECT.md печатается только когда файл отсутствует, устарел,
    // превысил бюджет или отстал от манифеста стека.
    const projectLine = projectReport(info.project)
    if (projectLine !== '') lines.push(projectLine)
    for (const warning of snapshot.warnings ?? []) {
      if (warning.code === 'legacy-done-mismatch' || warning.code === 'legacy-accepted-by-artifact') lines.push(warning.message)
    }
    if (snapshot.stage === 'unknown') {
      lines.push('Стадия неизвестна: проверьте state.json — /dspec')
    }
  }
  lines.push('', 'Что можно сейчас:')
  lines.push(...actionsFor(info.stage).map((action) => `  · ${action}`))
  return lines.join('\n')
}

/** `/dspec` без аргумента: статус + следующий шаг по стадии. */
export async function continueStatus(commandContext, invocation, workspace) {
  const { inspectStatus } = commandContext
  // Статус — чтение: стадия и шаг считаются общим снимком, ничего не записывая.
  const info = await inspectStatus(invocation, workspace)
  const listed = await listSnapshots(workspace, commandContext.config)
  // dir снимка — путь относительно workspace (`context/spec/NNN-slug`); в
  // info.active.dir лежит только имя каталога. Ищем по basename.
  const byDir = new Map(listed.items.map((item) => [path.posix.basename(item.dir), item]))
  // Активная спека — снимок из того же read-only reader (listSnapshots), что у
  // панели и сервиса: одинаковые стадия, гейты, вопросы, блокеры и диагностика.
  const active = info.active === undefined ? undefined : byDir.get(info.active.dir)
  const snapshots = { byDir, active: active ?? null }
  const stale = (active?.blockers ?? []).some((item) => item.code === 'approval-stale')
  const staleNote = stale
    ? '\n\nОдобрение устарело: артефакты менялись. Следующий /dspec build проверит объём заново.'
    : ''
  const text = `${statusText(commandContext, info, snapshots)}${staleNote}`
  if (info.specs.length === 0 || info.active === undefined || active === undefined) return { kind: 'success', text }

  const next = { step: active.nextStep, text: active.nextText }
  if (next.step === 'gate1' || next.step === 'gate2') {
    return { kind: 'success', text: `${text}\n\n${gateText(next.step, info.active.dir)}` }
  }
  if (next.step === 'done') {
    return { kind: 'success', text: `${text}\n\n${next.text}.` }
  }
  if (next.step === 'diagnose') {
    return { kind: 'success', text: `${text}\n\nСледующий шаг: ${next.text}` }
  }
  // Статус без запуска: следующий шаг выполняется явной командой этапа.
  return { kind: 'success', text: `${text}\n\nСледующий шаг: ${next.text} — ${active.nextCommand}` }
}
