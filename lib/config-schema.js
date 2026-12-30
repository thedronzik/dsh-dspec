/**
 * Конфиг плагина dspec: умолчания и Config-схема для нативной панели DSH.
 *
 * DSH показывает в форме плагина только volatile-поля Config. Пакет dspec не
 * зависит от `@deepseek-ai/schemastery`, поэтому схема описана в формате
 * Standard Schema и в форме дескрипторов Schemastery (type/meta/dict/toJSON),
 * которые понимает settings service DSH. Live-ссылки используют общий символ
 * cosmokit, чтобы DSH мог читать значения без перезапуска плагина.
 */

import { parseSettingsArg, SETTINGS_SPEC, SETTINGS_KEYS } from './settings.js'

/** Встроенные умолчания плагина; это нижний слой настроек dspec. */
export const DEFAULTS = {
  specsDir: 'context/spec',
  projectFile: 'PROJECT.md',
  stateFile: '.dspec/state.json',
  configFile: '.dspec/config.json',
  evidence: 'required',
  review: 'advisory',
  reviewMinSlices: 5,
  // S5/S7/S9: глубина спеки, ревью по риску, reasoning по этапам и мягкие бюджеты.
  depth: 'auto',
  reviewRisk: 'auto',
  artifactMaxLines: 200,
  executionPlanMaxBytes: 32768,
  budgetTokensPerFeature: 0,
  budgetTokensPerSpec: 0,
  reasoningPlan: 'medium',
  reasoningBuild: 'high',
  reasoningReview: 'low',
  slicesPerRun: 0,
  // 'slice' — один субагент на слайс (по умолчанию); 'all' — все слайсы одним.
  batching: 'slice',
  // Потолок субагентов за один build; 2 — безопасный дефолт (0 — без ограничения).
  maxSubagentsPerRun: 2,
  regressionSlice: false,
  // Режим обсуждения: off | on | auto и роли обсуждения (спека 017).
  opinions: 'off',
  roles: 'auto',
  // Подробность финального ответа этапов: full | brief | minimal (спека 030).
  verbosity: 'full',
  // Пределы PROJECT.md: сверх них — сигнал и предложение refresh.
  projectMaxLines: 60,
  projectMaxBytes: 6144,
  // Рекомендация модели оркестратора: проверяется в контекстной секции.
  orchestrator: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
  // Реализация — фоновым субагентом. Сейчас НЕ работает: сервис субагентов
  // не виден плагину на уровне профиля (ctx.subagents undefined), поэтому фон
  // молча отключается и идёт foreground. Держим false до починки инъекции.
  background: false,
}

/** Общий ключ live-ссылок cosmokit: позволяет DSH обновлять значение на месте. */
const WRITE = Symbol.for('cosmokit.volatile.write')

/** Живая ссылка на один параметр настройки. */
function live(value) {
  let current = value
  return Object.freeze({
    get: () => current,
    [WRITE](next) { current = next },
  })
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isRef = (value) => value !== null && typeof value === 'object' && typeof value.get === 'function'
const unwrap = (value) => (isRef(value) ? value.get() : value)

/** Значение настройки по умолчанию: вложенный effort живёт в orchestrator. */
function defaultSetting(key) {
  return key === 'orchestrator.reasoningEffort' ? DEFAULTS.orchestrator.reasoningEffort : DEFAULTS[key]
}

/** Строковое значение ключа для общей проверки `parseSettingsArg`. */
function settingText(key, rawRaw) {
  const raw = unwrap(rawRaw)
  if (raw === undefined || raw === null || raw === '') return String(defaultSetting(key))
  if (key === 'regressionSlice') {
    if (raw === true || raw === 'true') return 'true'
    if (raw === false || raw === 'false') return 'false'
    return String(raw)
  }
  if (key === 'roles' && Array.isArray(raw)) return raw.join(',')
  return String(raw)
}

/** Плоское значение известного ключа из распарсенного конфига. */
function plainSetting(key, rawRaw) {
  const raw = unwrap(rawRaw)
  if (raw === undefined || raw === null || raw === '') return defaultSetting(key)
  if (key === 'regressionSlice') return raw === true || raw === 'true'
  if (key === 'roles') return Array.isArray(raw) ? raw.join(',') : String(raw)
  const rule = SETTINGS_KEYS[key]
  if (Array.isArray(rule)) return String(raw)
  if (rule === 'list') return String(raw)
  const number = Number(raw)
  return Number.isFinite(number) ? number : defaultSetting(key)
}

/** JSON-описание узла схемы без методов и функций. */
function toJSONNode(node) {
  const out = { type: node.type, meta: { ...node.meta } }
  if (node.dict !== undefined) {
    out.dict = Object.fromEntries(Object.entries(node.dict).map(([key, child]) => [key, toJSONNode(child)]))
  }
  return out
}

/** Узел-дескриптор поля или объекта с toJSON. */
function node(type, meta, dict) {
  const result = { type, meta, ...(dict === undefined ? {} : { dict }) }
  result.toJSON = function toJSON() { return toJSONNode(this) }
  return result
}

/** Дескриптор листового volatile-поля: тип и ограничения для формы DSH. */
function fieldNode(entry) {
  const { key, rule, hint } = entry
  const meta = { volatile: true, default: defaultSetting(key), description: hint }
  if (key === 'regressionSlice') return node('boolean', meta)
  if (Array.isArray(rule) || rule === 'list') return node('string', meta)
  meta.min = rule === 'int1' ? 1 : 0
  meta.step = 1
  return node('number', meta)
}

/** Дерево полей в порядке SETTINGS_SPEC; effort вложен в orchestrator. */
function buildDict() {
  const dict = {}
  for (const entry of SETTINGS_SPEC) {
    if (entry.key !== 'orchestrator.reasoningEffort') {
      dict[entry.key] = fieldNode(entry)
      continue
    }
    if (dict.orchestrator === undefined) dict.orchestrator = node('object', {}, {})
    dict.orchestrator.dict.reasoningEffort = fieldNode(entry)
  }
  return dict
}

/**
 * Проверить и нормализовать конфиг плагина, сохранив служебные ключи.
 * Известные настройки проверяются тем же `parseSettingsArg`, что и команда.
 */
function validateConfig(input) {
  const source = input === undefined || input === null ? {} : input
  if (!isObject(source)) {
    return { issues: [{ message: 'config must be an object' }] }
  }
  const next = { ...source }
  const issues = []
  for (const entry of SETTINGS_SPEC) {
    const key = entry.key
    let raw
    if (key === 'orchestrator.reasoningEffort') {
      const orchestratorRaw = unwrap(source.orchestrator)
      if (orchestratorRaw !== undefined && orchestratorRaw !== null && !isObject(orchestratorRaw)) {
        issues.push({ message: 'orchestrator must be an object', path: ['orchestrator'] })
        continue
      }
      raw = orchestratorRaw?.['reasoningEffort']
    } else {
      raw = source[key]
    }
    const parsed = parseSettingsArg(`${key}=${settingText(key, raw)}`)
    if (parsed.error !== undefined) {
      issues.push({ message: parsed.error, path: key.split('.') })
      continue
    }
    if (key === 'orchestrator.reasoningEffort') {
      const orchestratorRaw = unwrap(source.orchestrator)
      next.orchestrator = {
        ...(isObject(orchestratorRaw) ? orchestratorRaw : {}),
        reasoningEffort: live(parsed.patch.orchestrator.reasoningEffort),
      }
    } else {
      next[key] = live(parsed.patch[key])
    }
  }
  return issues.length > 0 ? { issues } : { value: next }
}

/** Обычные значения без live-ссылок — для сохранения конфига. */
function simplifyConfig(value) {
  if (!isObject(value)) return value
  const out = { ...value }
  for (const entry of SETTINGS_SPEC) {
    const key = entry.key
    if (key === 'orchestrator.reasoningEffort') {
      const orchestratorRaw = unwrap(value.orchestrator)
      if (isObject(orchestratorRaw)) {
        out.orchestrator = { ...orchestratorRaw, reasoningEffort: unwrap(orchestratorRaw.reasoningEffort) }
      }
    } else if (key in value) {
      out[key] = unwrap(value[key])
    }
  }
  return out
}

/** Config-схема плагина для DSH: volatile-поля и стандартная проверка. */
export const Config = {
  type: 'object',
  meta: {},
  dict: buildDict(),
  '~standard': {
    version: 1,
    vendor: 'dsh-dspec',
    validate: validateConfig,
  },
  toJSON() { return toJSONNode(this) },
  simplify: simplifyConfig,
}

/**
 * Плоский конфиг для `apply`: разворачивает volatile-ссылки DSH и подставляет
 * умолчания, сохраняя служебные и неизвестные ключи. Одинаково работает с
 * обычным объектом из тестов и с конфигом, прошедшим проверку DSH.
 */
export function normalizePluginConfig(rawConfig) {
  const raw = isObject(rawConfig) ? rawConfig : {}
  const settings = {}
  for (const entry of SETTINGS_SPEC) {
    const key = entry.key
    if (key === 'orchestrator.reasoningEffort') continue
    settings[key] = plainSetting(key, raw[key])
  }
  const orchestratorRaw = unwrap(raw.orchestrator)
  const orchestrator = isObject(orchestratorRaw) ? orchestratorRaw : {}
  return {
    ...DEFAULTS,
    ...raw,
    ...settings,
    orchestrator: {
      ...DEFAULTS.orchestrator,
      ...orchestrator,
      reasoningEffort: plainSetting('orchestrator.reasoningEffort', orchestrator.reasoningEffort),
    },
  }
}
