/**
 * Host-сервис `dspecStatus`: фабрика объекта без ссылки на ctx. Диалоги,
 * субагенты, команды, модель и журнал сервису не доступны; `list` и `get`
 * только читают файлы workspace и считают снимок в памяти.
 *
 * Версия контракта — целое >= 1; capabilities одинаковы у сервиса и у снимка.
 */

import { CAPABILITIES, CONTRACT_VERSION, contractMeta, makeIssue } from './status-contract.js'
import { getSnapshot, listSnapshots } from './status-reader.js'

/** Диагностика ошибки вызова сервиса (неверный тип/исключение fs): без throw. */
function failure(code, message) {
  return [makeIssue(code, message, { category: 'read', blocking: true })]
}

/**
 * Создать сервис dspecStatus. `config` — только specsDir и опции PROJECT.md
 * (без путей записи); объект не хранит изменяемого кеша между вызовами.
 *
 * @param {{ specsDir?: string, projectFile?: string, projectMaxLines?: number, projectMaxBytes?: number }} [config]
 * @returns {{ contractVersion: number, capabilities: string[], list: (workspace: string) => Promise<object>, get: (workspace: string, ref: string) => Promise<object> }}
 */
export function createStatusService(config = {}) {
  const serviceConfig = {
    specsDir: typeof config?.specsDir === 'string' && config.specsDir !== '' ? config.specsDir : 'context/spec',
    projectFile: config?.projectFile,
    projectMaxLines: config?.projectMaxLines,
    projectMaxBytes: config?.projectMaxBytes,
  }

  /** Список всех спек: пустой каталог даёт пустые items и diagnostics. */
  const list = async (workspace) => {
    const meta = contractMeta()
    if (typeof workspace !== 'string' || workspace.trim() === '') {
      return { ...meta, items: [], diagnostics: failure('read-error', 'workspace не задан строкой') }
    }
    try {
      const result = await listSnapshots(workspace, serviceConfig)
      return { ...meta, items: result.items, diagnostics: result.diagnostics }
    } catch (error) {
      return { ...meta, items: [], diagnostics: failure('read-error', `ошибка чтения: ${String(error?.message ?? error)}`) }
    }
  }

  /** Снимок одной спеки по id, slug или каталогу; без исключений. */
  const get = async (workspace, ref) => {
    const meta = contractMeta()
    if (typeof workspace !== 'string' || workspace.trim() === '' || typeof ref !== 'string') {
      return { ...meta, snapshot: null, diagnostics: failure('read-error', 'workspace и ref должны быть строками') }
    }
    try {
      const result = await getSnapshot(workspace, ref, serviceConfig)
      return { ...meta, snapshot: result.snapshot, diagnostics: result.diagnostics }
    } catch (error) {
      return { ...meta, snapshot: null, diagnostics: failure('read-error', `ошибка чтения: ${String(error?.message ?? error)}`) }
    }
  }

  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    capabilities: [...CAPABILITIES],
    list,
    get,
  })
}
