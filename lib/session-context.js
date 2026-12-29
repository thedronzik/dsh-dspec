/**
 * Контекст чата и мягкий предохранитель смены спеки.
 *
 * Спека — внешнее состояние, а переписка остаётся в сессии навсегда. Поэтому
 * менять привязку безопасно только до появления сообщений: после них старый
 * контекст продолжает влиять на модель. Здесь нет запрета — команда спрашивает
 * человека и при явном подтверждении выполняется в том же чате.
 */

export const CONTEXT_OPTION_NEW_CHAT = 'Открыть новый чат'
export const CONTEXT_OPTION_CONTINUE = 'Всё равно продолжить здесь'
export const CONTEXT_OPTION_CANCEL = 'Отмена'

export const CONTEXT_WARNING_NOTE = 'Внимание: в этом чате уже есть переписка — старые сообщения остаются в контексте и могут влиять на новую спеку.'

/** События сессии: DSH отдаёт их журналом, а не полем `events`. */
export function sessionEventsOf(session) {
  if (Array.isArray(session?.events)) return session.events
  try {
    if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents(0)
    if (typeof session?.ownEvents === 'function') return session.ownEvents()
  } catch {
    // журнал недоступен — истории для нас нет
  }
  return []
}

/** Есть ли в чате сообщения пользователя или ассистента. */
export function hasConversationHistory(invocation) {
  const session = invocation?.agent?.session
  return sessionEventsOf(session).some((event) => event?.type === 'user/message' || event?.type === 'assistant/message')
}

/**
 * Спросить перед сменой спеки в чате с перепиской.
 *
 * @returns {Promise<{ proceed: boolean, warned: boolean, prompted: boolean,
 *   reason?: 'new-chat'|'cancel', command?: string }>}
 *   `proceed: false` — человек выбрал новый чат или отмену; мутацию не делаем.
 *   `proceed: true, warned: true, prompted: false` — диалог недоступен, действие
 *   выполняется, а предупреждение остаётся в тексте результата.
 */
export async function confirmContextChange(commandContext, invocation, { command = '/dspec', action = '' } = {}) {
  if (!hasConversationHistory(invocation)) return { proceed: true, warned: false, prompted: false }
  const question = action === ''
    ? 'В этом чате уже есть переписка. Смена спеки не очистит её: старые сообщения останутся в контексте и будут влиять на новую спеку. Рекомендуется открыть новый чат и повторить команду там.'
    : `${action} В этом чате уже есть переписка. Смена спеки не очистит её: старые сообщения останутся в контексте и будут влиять на новую спеку. Рекомендуется открыть новый чат и повторить команду там.`
  const result = await commandContext?.askUser?.(invocation, [{
    id: 'dspec-context',
    header: 'dspec · контекст',
    question,
    options: [
      { label: CONTEXT_OPTION_NEW_CHAT, description: 'Старый чат останется как есть; в новом чате повторите готовую команду из ответа.' },
      { label: CONTEXT_OPTION_CONTINUE, description: 'Старые сообщения останутся в контексте модели.' },
      { label: CONTEXT_OPTION_CANCEL, description: 'Ничего не менять.' },
    ],
  }])
  // Диалог недоступен: не блокируем работу, но предупреждаем в результате.
  if (result === undefined) return { proceed: true, warned: true, prompted: false, command }
  const selected = result.answers?.find((item) => item.id === 'dspec-context')?.selected?.[0]
  if (selected === CONTEXT_OPTION_CONTINUE) return { proceed: true, warned: true, prompted: true, command }
  if (selected === CONTEXT_OPTION_NEW_CHAT) return { proceed: false, warned: true, prompted: true, reason: 'new-chat', command }
  return { proceed: false, warned: true, prompted: true, reason: 'cancel', command }
}

/** Результат отменённой смены спеки: объясняет, что делать вместо неё. */
export function contextAbortResult(confirmation) {
  const command = confirmation?.command ?? '/dspec'
  if (confirmation?.reason === 'new-chat') {
    return {
      kind: 'success',
      text: `Действие в этом чате отменено. Откройте новый чат и отправьте в нём: ${command}.`,
      contextCancelled: true,
    }
  }
  return { kind: 'success', text: 'Действие отменено. Контекст и активная спека не изменены.', contextCancelled: true }
}

/** Добавить предупреждение в результат, если диалог предупреждения не показывался. */
export function withContextWarning(result, confirmation) {
  if (confirmation?.prompted !== false || confirmation?.warned !== true) return result
  if (result?.kind !== 'success') return result
  return { ...result, text: `${CONTEXT_WARNING_NOTE}\n\n${result.text}` }
}
