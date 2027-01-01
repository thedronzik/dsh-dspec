/**
 * Доставка сообщения модели.
 *
 * Живёт отдельным модулем: от него зависит и команда `build`, и починка
 * артефактов, а импорт через `lib/index.js` создал бы цикл (index импортирует
 * обработчики команд). `lib/index.js` реэкспортирует имя для прежних вызовов.
 */

import { randomUUID } from 'node:crypto'

/**
 * Создать идентифицированное пользовательское сообщение.
 *
 * DSH хранит событие user/message, а при переоткрытии сессии проверяет
 * непустой id сообщения. Fallback без id проходил при записи, но делал журнал
 * нечитаемым после рестарта; поэтому идентичность задаётся всегда здесь, без импорта
 * приватных пакетов рантайма.
 */
export function createDsUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'dspec', form: 'command' },
  }
}

/** Доставить сообщение модели. */
export async function deliver(invocation, text) {
  const agent = invocation?.agent
  if (typeof agent?.followup !== 'function') return false
  try {
    await agent.followup(createDsUserMessage(text))
    return true
  } catch {
    return false
  }
}
