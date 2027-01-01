/**
 * Привязка существующей спеки к сессии — одна операция для `/dspec continue`,
 * выбора из списка и `new` по уже существующей задаче.
 *
 * Она не меняет спеку и другие сессии и не пишет handoff: переход между
 * спеками внутри чата больше не является штатным сценарием.
 */

import path from 'node:path'

import {
  deriveStage,
  migrateSpecState,
  readSessionPointer,
  readSpecState,
  stateForSpec,
  writeSessionState,
} from '../state.js'

/**
 * Записать указатель сессии на спеку.
 *
 * @param {object} commandContext
 * @param {{ workspace: string, session: object }} target
 * @param {{ dir: string }} spec
 * @param {{ name?: string, textPrefix?: string }} [options]
 * @returns {Promise<{ kind: 'success', text: string }>}
 */
export async function attachSpec(commandContext, { workspace, session }, spec, options = {}) {
  const { config } = commandContext
  const specDir = path.resolve(workspace, config.specsDir, spec.dir)
  const binding = (bound, reason) => ({
    specId: spec.dir,
    specDir: path.relative(workspace, specDir).split(path.sep).join('/'),
    sessionId: session.id,
    bound,
    reason,
  })
  try {
    const existing = await readSessionPointer(workspace, session.id)
    let already = existing?.spec === spec.dir
    if (!already) {
      // Сначала переносим legacy-состояние целевой спеки: указатель не несёт рабочих полей.
      await migrateSpecState(workspace, config, spec.dir, session.id)
      const name = options.name ?? (session.name || '')
      await writeSessionState(workspace, config, session.id, name, stateForSpec(spec.dir))
    }
    const confirmed = await readSessionPointer(workspace, session.id)
    already = existing?.spec === spec.dir
    if (confirmed?.spec !== spec.dir) {
      return {
        kind: 'error',
        text: `Привязка не подтверждена: указатель сессии ${session.id} не указывает на ${spec.dir}. Повторите /dspec continue ${spec.dir}.`,
        binding: binding(false, 'verify-mismatch'),
      }
    }
    const state = await readSpecState(specDir)
    const stage = deriveStage(specDir, state)
    const text = already
      ? `Спека ${spec.dir} уже активна в этом чате (${session.id}). Дальше: /dspec`
      : `${options.textPrefix ?? ''}Продолжаем: ${spec.dir}. Стадия: ${stage}. Дальше: /dspec`
    return { kind: 'success', text, binding: binding(true, already ? 'already-bound' : 'bound') }
  } catch (error) {
    return {
      kind: 'error',
      text: `Не удалось привязать спеку ${spec.dir} к сессии ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
      binding: binding(false, 'write-failed'),
    }
  }
}
