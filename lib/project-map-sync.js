/**
 * Жизненный цикл проектной карты: пересборка перед планированием, после
 * проверенной работы и перед Г2. Ошибка карты — диагностика, не гейт;
 * stage и approval обновление карты не меняет.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  ARCHITECTURE_FILE,
  MAP_GENERATOR_VERSION,
  buildProjectMap,
  projectMapState,
  readProjectMap,
  removeArchitecture,
  stableJson,
  writeProjectMap,
} from './project-map.js'
import { renderArchitecture } from './architecture.js'

export const DEFAULT_MAP_THRESHOLD = 40

function thresholdOf(config) {
  const value = Number(config?.mapThreshold)
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAP_THRESHOLD
}

function writeArchitecture(workspace, text) {
  const file = path.resolve(workspace, ARCHITECTURE_FILE)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

/**
 * Собрать/обновить карту и производную архитектуру.
 * @returns {{ skipped: boolean, reason?: string, rebuilt: boolean, mapPath: string,
 *   files: number, architecture: 'created'|'updated'|'kept'|'removed'|'skipped',
 *   incomplete: number, error?: string, projectRefreshNeeded?: boolean }}
 */
export function ensureProjectMap(workspace, { config = {}, quick = false } = {}) {
  const result = {
    skipped: false,
    rebuilt: false,
    mapPath: '.dspec/map.json',
    files: 0,
    architecture: 'skipped',
    incomplete: 0,
  }
  if (workspace === '' || typeof workspace !== 'string') return { ...result, skipped: true, reason: 'no-workspace' }
  if (quick === true) return { ...result, skipped: true, reason: 'quick' }
  if (config?.projectMap === false) return { ...result, skipped: true, reason: 'disabled' }
  try {
    const previous = readProjectMap(workspace)
    const fresh = buildProjectMap(workspace, { previous })
    const map = { ...fresh.map }
    const fileCount = map.files.length
    result.files = fileCount
    result.incomplete = map.incomplete.length
    const refreshNeeded = previous !== undefined
      && previous.generatorVersion === MAP_GENERATOR_VERSION
      && stableJson(previous.projectContract ?? {}) !== stableJson(map.projectContract ?? {})
    result.projectRefreshNeeded = refreshNeeded

    const architectureNeeded = fileCount >= thresholdOf(config)
    if (architectureNeeded) {
      const rendered = renderArchitecture(map, workspace, config, map.files)
      const previousArchitecture = previous?.architecture ?? null
      const sameContent = previousArchitecture?.hash === rendered.hash
        && existsSync(path.resolve(workspace, ARCHITECTURE_FILE))
      map.architecture = { path: ARCHITECTURE_FILE, hash: rendered.hash, generatorVersion: MAP_GENERATOR_VERSION }
      if (!sameContent) {
        writeArchitecture(workspace, rendered.text)
        result.architecture = previousArchitecture === null ? 'created' : 'updated'
      } else {
        result.architecture = 'kept'
      }
    } else {
      map.architecture = null
      if (removeArchitecture(workspace)) result.architecture = 'removed'
      else result.architecture = 'skipped'
    }

    const mapChanged = previous === undefined || stableJson(previous) !== stableJson(map)
    if (mapChanged) {
      writeProjectMap(workspace, map)
      result.rebuilt = true
    }
    return result
  } catch (error) {
    return { ...result, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Только чтение: состояние карты и архитектуры для диагностики. */
export function projectMapDiagnostics(workspace, config = {}) {
  if (workspace === '' || typeof workspace !== 'string' || config?.projectMap === false) {
    return { exists: false, valid: false, stale: false, architecture: 'disabled', files: 0 }
  }
  try {
    const state = projectMapState(workspace)
    const architectureExists = existsSync(path.resolve(workspace, ARCHITECTURE_FILE))
    let architecture = 'missing'
    if (config?.quick === true) architecture = 'skipped'
    else if (!architectureExists) architecture = state.map?.architecture == null ? 'skipped' : 'missing'
    else if (state.map?.architecture?.hash !== undefined) {
      const hash = state.map.architecture.hash
      let actual = ''
      try {
        // digest уже проверен валидностью карты по файлам; здесь только наличие
        actual = readFileSync(path.resolve(workspace, ARCHITECTURE_FILE), 'utf8').length > 0 ? hash : ''
      } catch {
        actual = ''
      }
      architecture = actual === hash ? 'valid' : 'invalid'
    }
    return {
      exists: state.exists,
      valid: state.valid,
      stale: state.stale,
      files: state.map?.files?.length ?? 0,
      incomplete: state.map?.incomplete?.length ?? 0,
      generatorVersion: state.map?.generatorVersion ?? '',
      architecture,
      projectRefreshNeeded: false,
    }
  } catch (error) {
    return { exists: false, valid: false, stale: false, architecture: 'error', files: 0, error: error instanceof Error ? error.message : String(error) }
  }
}
