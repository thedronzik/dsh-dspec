/**
 * Публичный протокол интеграции dspec с внешними оркестраторами.
 *
 * Канонический источник — `contract/dspec-protocol.json` в пакете. Сервис
 * `dspecProtocol` возвращает его копию, чтобы потребитель не мог изменить
 * манифест процесса и не читал внутренности установленного пакета.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PROTOCOL_FILE = new URL('../contract/dspec-protocol.json', import.meta.url)

/** Прочитать и проверить базовую форму манифеста. */
export function readProtocolManifest(file = PROTOCOL_FILE) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof manifest?.protocolVersion !== 'string' || manifest.protocolVersion === '') {
    throw new Error('dspecProtocol: в манифесте нет protocolVersion')
  }
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
    throw new Error('dspecProtocol: в манифесте нет capabilities')
  }
  if (manifest.commands === null || typeof manifest.commands !== 'object') {
    throw new Error('dspecProtocol: в манифесте нет commands')
  }
  return manifest
}

function copy(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Сервис протокола. `describe()` каждый раз отдаёт независимую копию
 * манифеста; версия и возможности доступны и полями для дешёвой проверки.
 */
export function createProtocolService(manifest = readProtocolManifest()) {
  const source = copy(manifest)
  const versionMajor = () => Number.parseInt(String(source.protocolVersion).split('.')[0], 10)
  const checkCompatibility = (request = {}) => {
    const reasons = []
    const major = Number(request?.major)
    if (!Number.isInteger(major) || major !== versionMajor()) {
      reasons.push(`major ${Number.isInteger(major) ? major : '?'} не совпадает с поддерживаемым ${versionMajor()}`)
    }
    const required = Array.isArray(request?.capabilities) ? request.capabilities : []
    for (const capability of required) {
      if (!source.capabilities.includes(capability)) reasons.push(`нет возможности ${capability}`)
    }
    return { ok: reasons.length === 0, manual: reasons.length > 0, reasons }
  }
  return Object.freeze({
    protocolVersion: source.protocolVersion,
    capabilities: Object.freeze([...source.capabilities]),
    describe: () => copy(source),
    checkCompatibility,
  })
}

/** Абсолютный путь канонического файла — для диагностики и тестов. */
export function protocolFile() {
  return fileURLToPath(PROTOCOL_FILE)
}
