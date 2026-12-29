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
  // Сначала переносим legacy-состояние целевой спеки: указатель не несёт рабочих полей.
  await migrateSpecState(workspace, config, spec.dir, session.id)
  const name = options.name ?? (session.name || '')
  await writeSessionState(workspace, config, session.id, name, stateForSpec(spec.dir))
  const state = await readSpecState(specDir)
  const stage = deriveStage(specDir, state)
  return {
    kind: 'success',
    text: `${options.textPrefix ?? ''}Продолжаем: ${spec.dir}. Стадия: ${stage}. Дальше: /dspec`,
  }
}
