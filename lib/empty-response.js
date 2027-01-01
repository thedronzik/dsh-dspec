/**
 * Ограниченный backoff на пустые ответы модели: пустой ход (нет текста и
 * вызовов инструментов) повторяется не больше лимита, затем этап явно
 * останавливается с ошибкой и метрикой retry.
 */

export const EMPTY_RETRY_LIMIT = 1
export const EMPTY_BACKOFF_MS = Object.freeze([1000, 2000, 4000])

/** Решение по числу уже сделанных повторов. */
export function emptyResponseStep({ attempts = 0, limit = EMPTY_RETRY_LIMIT, backoffMs = EMPTY_BACKOFF_MS } = {}) {
  const used = Number.isFinite(Number(attempts)) ? Math.max(0, Number(attempts)) : 0
  const max = Number.isFinite(Number(limit)) ? Math.max(0, Number(limit)) : EMPTY_RETRY_LIMIT
  if (used < max) {
    const delay = backoffMs[Math.min(used, backoffMs.length - 1)] ?? 1000
    return { action: 'retry', attempts: used + 1, delayMs: delay }
  }
  return { action: 'fail', attempts: used, delayMs: 0 }
}

/** Пустой ли пустой ход по событию turn/end (форма полей — best effort). */
export function isEmptyTurnEvent(event) {
  if (event === null || typeof event !== 'object') return false
  if (event.type !== 'turn/end') return false
  const message = event.message ?? event.assistant ?? event.data ?? event.payload ?? {}
  if (message === null || typeof message !== 'object') return false
  if (message.error !== undefined && message.error !== null) return false
  const content = Array.isArray(message.content) ? message.content : []
  const text = content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
    .trim()
  const toolUse = content.some((block) => block !== null && typeof block === 'object'
    && (block.type === 'tool_use' || block.type === 'tool-call' || block.type === 'tool_call'))
  const toolCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0
  return text === '' && !toolUse && !toolCalls
}

/**
 * Контроллер ограниченных повторов. Зависимости передаются функциями, чтобы
 * проверять переходы без DSH и таймеров.
 */
export function createEmptyResponseGuard({ limit = EMPTY_RETRY_LIMIT, backoffMs = EMPTY_BACKOFF_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const pending = new Map()

  function schedule(key, task) {
    if (key === undefined || key === null || key === '') return false
    pending.set(String(key), { ...task, attempts: 0, busy: false })
    return true
  }

  async function handle(key, event = { type: 'turn/end' }) {
    const id = String(key ?? '')
    const task = pending.get(id)
    if (task === undefined || task.busy === true || !isEmptyTurnEvent(event)) return { action: 'none', attempts: task?.attempts ?? 0 }
    task.busy = true
    const step = emptyResponseStep({ attempts: task.attempts, limit, backoffMs })
    task.attempts = step.attempts
    try {
      task.record?.({ kind: 'empty-response', action: step.action, attempts: step.attempts })
      if (step.action === 'retry') {
        await sleep(step.delayMs)
        const sent = await task.retry?.()
        if (sent === true) return { action: 'retry', attempts: step.attempts }
        pending.delete(id)
        try { await task.fail?.() } catch { /* ошибка отчёта не ломает остановку */ }
        return { action: 'fail', attempts: step.attempts }
      }
      pending.delete(id)
      try { await task.fail?.() } catch { /* ошибка отчёта не ломает остановку */ }
      return { action: 'fail', attempts: step.attempts }
    } finally {
      if (pending.get(id) === task) task.busy = false
    }
  }

  return {
    schedule,
    handle,
    cancel: (key) => pending.delete(String(key ?? '')),
    peek: (key) => pending.get(String(key ?? '')),
  }
}

/** Подключить к событиям сессий; контроллер кладётся в commandContext. */
export function attachEmptyResponseGuard(ctx, commandContext) {
  const guard = createEmptyResponseGuard()
  commandContext.emptyResponseGuard = guard
  if (typeof ctx?.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const id = session?.id ?? session?.header?.id
      if (id !== undefined && id !== null && id !== '') void guard.handle(id, event)
    })
  }
  return guard
}
