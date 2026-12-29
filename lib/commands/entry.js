/**
 * Вход в dspec: `/dspec continue` и голый `/dspec` в чате без активной спеки.
 *
 * Продолжение выбирает существующую спеку из списка (или по id) и привязывает
 * её к текущему чистому чату, не запуская ход модели. В чате с перепиской
 * смена привязки сначала показывает предупреждение; при подтверждении
 * выполняется, потому что запрет не заменяет осознанный выбор человека.
 */

import path from 'node:path'

import { listSpecs, matchSpec, readSessionState } from '../state.js'
import { listSnapshots } from '../status-reader.js'
import { orderSpecs } from '../panel.js'
import {
  confirmContextChange,
  contextAbortResult,
  withContextWarning,
} from '../session-context.js'
import { attachSpec } from './attach.js'
import { createSpecCommand } from './new.js'
import { continueStatus } from './status.js'

const SWITCH_ALIAS_NOTE = 'Команда /dspec switch устарела — используйте /dspec continue.'
const ENTRY_NEW = 'Начать новую спеку'
const ENTRY_CONTINUE = 'Продолжить существующую'

/** Завернуть успех с пояснением про старый alias switch. */
function withAlias(result, alias) {
  if (alias !== true || result?.kind !== 'success' || result.contextCancelled === true) return result
  return { ...result, text: `${result.text}\n\n${SWITCH_ALIAS_NOTE}` }
}

/** Спек в порядке списка продолжения: незавершённые, затем последняя принятая. */
async function specChoices(commandContext, workspace) {
  const listed = await listSnapshots(workspace, commandContext.config)
  return orderSpecs(listed.items.map((item) => ({
    id: item.id,
    topic: item.topic,
    stage: item.stage,
    // Указатель сессии хранит имя каталога внутри specsDir, как и listSpecs.
    dir: path.posix.basename(item.dir),
    done: item.stage === 'done',
  })))
}

/** Вопрос выбора спеки для продолжения. */
async function pickSpec(commandContext, invocation, workspace) {
  const choices = await specChoices(commandContext, workspace)
  if (choices.length === 0) {
    return { kind: 'error', text: 'Спек пока нет. Создать новую: /dspec new <тема|ссылка>' }
  }
  const labels = new Map()
  const options = choices.map((spec) => {
    const label = `${spec.id} — ${spec.topic === '' ? 'без темы' : spec.topic} (${spec.stage})`
    labels.set(label, spec)
    return { label, description: spec.dir }
  })
  const result = await commandContext.askUser(invocation, [{
    id: 'dspec-continue',
    header: 'dspec · продолжить',
    question: 'Какую спеку продолжить в этом чате?',
    options,
  }])
  if (result === undefined) {
    const lines = choices.map((spec) => `  · /dspec continue ${spec.id} — ${spec.topic === '' ? 'без темы' : spec.topic} (${spec.stage})`)
    return { kind: 'success', text: `Выберите спеку командой:\n${lines.join('\n')}` }
  }
  const answer = result.answers?.find((item) => item.id === 'dspec-continue')
  const selected = answer?.custom?.trim() || answer?.selected?.[0]
  if (selected === undefined || selected === '') return { kind: 'success', text: 'Выбор отменён. Активная спека не изменена.' }
  const spec = labels.get(selected) ?? choices.find((item) => item.id === selected || item.dir === selected)
  if (spec === undefined) return { kind: 'error', text: `Спека «${selected}» не найдена.` }
  return { spec }
}

/**
 * `/dspec continue [id]` — привязать существующую спеку к этому чату.
 * В чистом чате без предупреждения; в чате с перепиской — после вопроса.
 */
export async function continueCommand(commandContext, invocation, options = {}) {
  const { config } = commandContext
  const { workspace, session, rest = '', alias = false } = options
  const state = await readSessionState(workspace, config, session.id, session.createdAt)
  let spec
  if (String(rest).trim() === '') {
    const picked = await pickSpec(commandContext, invocation, workspace)
    if (picked.spec === undefined) return withAlias(picked, alias)
    spec = picked.spec
  } else {
    const specs = await listSpecs(path.resolve(String(workspace ?? ''), config.specsDir))
    const found = matchSpec(specs, String(rest).trim())
    if (found === undefined) return { kind: 'error', text: `Спека "${rest}" не найдена.` }
    spec = { ...found, stage: '' }
  }
  if (state.spec === spec.dir) {
    return withAlias({ kind: 'success', text: `Спека ${spec.dir} уже активна в этом чате. Дальше: /dspec` }, alias)
  }
  const command = `/dspec continue ${spec.dir}`
  const confirmation = await confirmContextChange(commandContext, invocation, {
    command,
    action: 'Вы хотите продолжить другую спеку в этом чате.',
  })
  if (!confirmation.proceed) return contextAbortResult(confirmation)
  const result = await attachSpec(commandContext, { workspace, session }, spec, {
    name: session.name || state.session?.name || '',
  })
  return withAlias(withContextWarning(result, confirmation), alias)
}

/** Старое имя команды: тот же continue, но с пояснением о переименовании. */
export async function switchCommand(commandContext, invocationOrOptions, options) {
  const direct = options === undefined && invocationOrOptions !== undefined && invocationOrOptions.workspace !== undefined
  const invocation = direct ? undefined : invocationOrOptions
  const resolved = direct ? invocationOrOptions : (options ?? {})
  return continueCommand(commandContext, invocation, { ...resolved, alias: true })
}

/** Спросить тему новой спеки в мастере входа. */
async function askTopic(commandContext, invocation) {
  const result = await commandContext.askUser(invocation, [{
    id: 'dspec-topic',
    header: 'dspec · новая спека',
    question: 'Опишите задачу или вставьте ссылку на ТЗ:',
    options: [],
  }])
  if (result === undefined) return { topic: '' }
  const answer = result.answers?.find((item) => item.id === 'dspec-topic')
  return { topic: String(answer?.custom ?? answer?.selected?.[0] ?? '').trim() }
}

/**
 * Голый `/dspec`: в привязанном чате — статус, в чистом без привязки — выбор
 * «новая или продолжить». Мастер не является постоянным режимом: отмена или
 * недоступность диалога не меняют состояние.
 */
export async function entryCommand(commandContext, invocation, { workspace, session }) {
  const { config } = commandContext
  const state = await readSessionState(workspace, config, session.id, session.createdAt)
  if (typeof state.spec === 'string' && state.spec !== '') return continueStatus(commandContext, invocation, workspace)

  const specs = await specChoices(commandContext, workspace)
  // Спек нет: спрашивать «новую или продолжить» нечего.
  if (specs.length === 0) {
    const asked = await askTopic(commandContext, invocation)
    if (asked.topic === '') {
      return {
        kind: 'success',
        text: 'Нет активной спеки и сохранённых спек. Начать новую: /dspec new <тема|ссылка> (в новом чате).',
      }
    }
    return createSpecCommand(commandContext, invocation, { workspace, session, topic: asked.topic })
  }

  const result = await commandContext.askUser(invocation, [{
    id: 'dspec-entry',
    header: 'dspec · новый чат',
    question: 'С чего начнём в этом чате?',
    options: [
      { label: ENTRY_NEW, description: 'Описать новую задачу и запустить планирование' },
      { label: ENTRY_CONTINUE, description: 'Выбрать существующую спеку из последних' },
    ],
  }])
  if (result === undefined) {
    return {
      kind: 'success',
      text: '/dspec не может задать вопрос в этом хосте. В новом чате используйте:\n  · /dspec new <тема|ссылка> — новая спека\n  · /dspec continue — продолжить существующую',
    }
  }
  const answer = result.answers?.find((item) => item.id === 'dspec-entry')
  const selected = answer?.selected?.[0]
  const custom = String(answer?.custom ?? '').trim()
  if (custom !== '') {
    return createSpecCommand(commandContext, invocation, { workspace, session, topic: custom })
  }
  if (selected === ENTRY_CONTINUE) {
    return continueCommand(commandContext, invocation, { workspace, session, rest: '' })
  }
  if (selected !== ENTRY_NEW) return { kind: 'success', text: 'Выбор отменён. Активная спека не изменена.' }
  const asked = await askTopic(commandContext, invocation)
  if (asked.topic === '') {
    return { kind: 'success', text: 'Тема не задана. Новая спека не создана. Для быстрого входа: /dspec new <тема|ссылка>' }
  }
  return createSpecCommand(commandContext, invocation, { workspace, session, topic: asked.topic })
}
