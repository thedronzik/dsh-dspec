/**
 * Область действия настроек (спека 018, FR-002): собственное значение спеки,
 * общее значение `.dspec/config.json` и дефолт плагина.
 *
 * Модуль отдельный от `settings.js`, потому что `settings.js` остаётся чистым
 * набором данных и разбором аргумента (у него свой лимит строк), а здесь —
 * расчёт действующего значения и чтение слоёв с диска. Валидацию значения
 * этот модуль не дублирует: пишет и проверяет команда (`parseSettingsArg`).
 */

import path from 'node:path'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

import { readConfig, readSpecState } from './state.js'
import { SETTINGS_KEYS, SETTINGS_SPEC, settingsKinds, settingsOptions, settingsValue } from './settings.js'

/**
 * Значение ключа из одного слоя; «не задано» — undefined.
 * `dflt` — умолчание ключа (`opinions`/`roles`): такое же значение не своё,
 * потому что словарь подставляет его и для пустого слоя.
 */
function pickValue(config, key, dflt) {
  let picked
  if (key === 'orchestrator.reasoningEffort') picked = config?.orchestrator?.reasoningEffort
  else if (key === 'regressionSlice') picked = config?.regressionSlice
  else picked = config?.[key]
  if (picked === undefined || picked === null) return undefined
  if (typeof picked === 'string' && picked.trim() === '') return undefined
  // `roles` допускает и массив в конфиге — в настройках он хранится строкой.
  const shown = String(Array.isArray(picked) ? picked.join(',') : picked)
  return dflt !== undefined && shown === String(dflt) ? undefined : shown
}

/** Значение `opinions`/`roles`, которое неотключаемо подставляет словарь. */
const KEY_DEFAULT = { opinions: 'off', roles: 'auto' }
/** Умолчание для пустого слоя без значения в слоях: `verbosity` (спека 030) — полный ответ. */
const KEY_FALLBACK = { verbosity: 'full' }

/** Слой «дефолтов»: база плагина; неотключаемые умолчания обсуждения — отдельно. */
function withoutDefaults(config) {
  const copy = { ...(config ?? {}) }
  // `roles` без значения — умолчание `auto`: слой его не задаёт (область default).
  delete copy.roles
  return copy
}

/** Патч значения в форме, которую понимает конфиг и `state.json` спеки. */
export function patchForKey(key, value) {
  const patch = {}
  if (key === 'orchestrator.reasoningEffort') patch.orchestrator = { reasoningEffort: value }
  else if (key === 'regressionSlice') patch.regressionSlice = value === 'true' || value === true
  else if (SETTINGS_KEYS[key] === 'list') patch.roles = value
  else if (Array.isArray(SETTINGS_KEYS[key])) patch[key] = String(value)
  else patch[key] = Number(value)
  return patch
}

/** Подпись области действия: `spec`, `common` или `default`. */
export function scopeLabel(scope) {
  if (scope === 'spec') return 'spec'
  if (scope === 'common') return 'common'
  return 'default'
}

/** Название области по-русски — для текста `/dspec settings`. */
export function scopeName(scope) {
  if (scope === 'spec') return 'значение спеки'
  if (scope === 'common') return 'общее значение'
  return 'по умолчанию'
}

/**
 * Границы диапазона числовых настроек: подсказка «ⓘ» называет реальные
 * пределы, а не общий счётчик. Слайсы и порог ревью — небольшие числа,
 * а бюджеты PROJECT.md — сотни строк и тысячи байт.
 */
const RANGE_BOUNDS = {
  slicesPerRun: { min: 0, max: 99 },
  maxSubagentsPerRun: { min: 0, max: 99 },
  reviewMinSlices: { min: 0, max: 99 },
  projectMaxLines: { min: 1, max: 999 },
  projectMaxBytes: { min: 1, max: 99_999 },
}

/**
 * Диапазон числовой настройки для подсказки «ⓘ» (FR-004): `{ min, max, step }`.
 * `int0` — от 0, `int1` — от 1; верх — из `RANGE_BOUNDS` по ключу. Список ролей
 * — не число, у него диапазона нет.
 * @param {string} key — ключ настройки.
 * @param {number} step — шаг из `settingsKinds`.
 * @returns {{ min: number, max: number, step: number } | null}
 */
function settingsRange(key, step) {
  const rule = SETTINGS_KEYS[key]
  const bounds = RANGE_BOUNDS[key]
  if (bounds !== undefined) return { min: bounds.min, max: bounds.max, step }
  if (rule === 'int0') return { min: 0, max: 99, step }
  if (rule === 'int1') return { min: 1, max: 999, step }
  return null
}

/**
 * Действующие настройки (FR-001, FR-002): приоритет «спека → `.dspec/config.json`
 * → дефолт». Чистая функция: файлы читает вызывающий.
 *
 * Кроме значения каждая строка несёт то, что нужно форме настроек (спека 025,
 * FR-003, FR-004): группу формы (`group`), описание (`description` — из `hint`),
 * допустимые значения (`allowed`: варианты списком или диапазон с шагом) и
 * место хранения (`storage` — `spec`, `common` или `default`).
 *
 * @param {{ defaults?: object, common?: object, specState?: object }} input
 * @returns {Array<{ key: string, title: string, group: string, description: string,
 *   value: string, allowed: string[],
 *   scope: 'spec'|'common'|'default', storage: 'spec'|'common'|'default',
 *   range: { min: number, max: number, step: number } | null,
 *   control: string, step: number, isSpec: boolean }>}
 */
export function readEffectiveSettings({ defaults = {}, common = {}, specState = {} } = {}) {
  const own = specState !== null && typeof specState === 'object' ? specState.settings : undefined
  const specSettings = own !== null && typeof own === 'object' ? own : {}
  return SETTINGS_SPEC.map((entry) => {
    const { key } = entry
    // Умолчание ключа: обычный пропуск слоя или неотключаемое значение словаря.
    const fallback = KEY_DEFAULT[key] ?? KEY_FALLBACK[key]
    // База — умолчания плагина; общий конфиг и спека перекрывают их по одному.
    const fromDefault = pickValue(defaults, key)
    // Явно заданные verbosity=full в слоях — не «не задано»: область должна быть видна.
    const fromCommon = key === 'verbosity' ? pickValue(common, key) : pickValue(common, key, fallback)
    const fromSpec = key === 'verbosity' ? pickValue(specSettings, key) : pickValue(specSettings, key, KEY_DEFAULT[key] ?? fromCommon)
    const scope = fromSpec !== undefined ? 'spec' : fromCommon !== undefined ? 'common' : 'default'
    const value = scope === 'spec' ? fromSpec : scope === 'common' ? fromCommon : (fromDefault ?? fallback ?? '')
    const { control, step } = settingsKinds(key)
    // Перечислимые ключи отдают варианты; у числовых и списка ролей их нет.
    const options = Array.isArray(SETTINGS_KEYS[key]) ? settingsOptions(key) : []
    return {
      key,
      title: entry.title,
      // Группа формы настроек (FR-003): «Прогон», «Проверки и приёмка», …
      group: entry.group ?? 'run',
      // Что меняет параметр — подсказка «ⓘ» (FR-004) и текст карточки.
      description: entry.hint,
      purpose: entry.purpose ?? entry.hint,
      valueHints: entry.valueHints ?? {},
      // Значение строкой — для попапа и сравнения; `raw` — в типе слоя.
      value: value === undefined || value === null ? '' : String(value),
      raw: value,
      defaultValue: fromDefault === undefined || fromDefault === null ? (fallback ?? '') : String(fromDefault),
      fallbackValue: fromCommon !== undefined ? String(fromCommon) : (fromDefault === undefined || fromDefault === null ? String(fallback ?? '') : String(fromDefault)),
      fallbackScope: fromCommon !== undefined ? 'common' : 'default',
      allowed: options,
      // Допустимые значения для подсказки: список вариантов или диапазон.
      range: Array.isArray(SETTINGS_KEYS[key]) || options.length > 0 ? null : settingsRange(key, step),
      scope,
      // Место хранения значения: «спека», «общее» или «умолчание».
      storage: scope,
      control,
      step,
      // Область `spec` без значения не бывает: по ней попап решает про «сброс».
      isSpec: scope === 'spec',
    }
  })
}

/** Режимы подробности ответа (спека 030, FR-002): всё остальное — `full`. */
const VERBOSITIES = ['full', 'brief', 'minimal']

/**
 * Действующий режим `verbosity` по слоям (спека 030, AC-004/AC-005):
 * спека → `.dspec/config.json` → `full`. Неизвестное значение слоя
 * отклоняется тем же правилом, что и команда, — как не заданное.
 *
 * @param {{ defaults?: object, common?: object, specState?: object }} layers
 * @returns {'full'|'brief'|'minimal'}
 */
export function effectiveVerbosity(layers = {}) {
  const row = readEffectiveSettings(layers).find((item) => item.key === 'verbosity')
  const value = String(row?.value ?? '').trim().toLowerCase()
  return VERBOSITIES.includes(value) ? value : 'full'
}

/**
 * Действующий `verbosity` с диска: дефолты плагина, общий конфиг и активная
 * спека. Без каталога спеки слои спеки пусты — действует общий или `full`.
 * Ошибка чтения не роняет этап: используется `full`.
 *
 * @param {string} workspace
 * @param {object} config
 * @param {string} [specDir]
 * @param {object} [localConfig] — уже прочитанный слой `readConfig`.
 * @returns {Promise<'full'|'brief'|'minimal'>}
 */
export async function effectiveVerbosityOf(workspace, config, specDir, localConfig) {
  try {
    const layers = await readSettingsLayers(workspace, config, specDir, localConfig)
    return effectiveVerbosity(layers)
  } catch {
    return 'full'
  }
}

/**
 * Действующее значение произвольной настройки по слоям (спека → общий конфиг
 * → дефолт). Ошибка чтения не роняет этап: возвращается fallback.
 */
export async function effectiveSettingOf(workspace, config, specDir, localConfig, key, fallback) {
  try {
    const layers = await readSettingsLayers(workspace, config, specDir, localConfig)
    const row = readEffectiveSettings(layers).find((item) => item.key === key)
    if (row === undefined || row.value === undefined || row.value === null || row.value === '') return fallback
    return row.value
  } catch {
    return fallback
  }
}

/**
 * Слои настроек: дефолты плагина, общий конфиг и `state.json` спеки.
 *
 * `config` — база плагина; `localConfig` — она же, слитая с `.dspec/config.json`
 * (`readConfig`), если вызывающий её уже прочитал. Отдельного чтения файла нет:
 * один источник, общий с остальными командами.
 */
export async function readSettingsLayers(workspace, config, specDir, localConfig) {
  const base = config ?? {}
  // Слитый конфиг: либо готовый от вызывающего, либо читаем сами.
  const merged = localConfig ?? await readConfig(workspace, base.configFile, { ...base })
  const common = {}
  let rawVerbosity
  if (typeof workspace === 'string' && workspace !== '' && typeof base.configFile === 'string') {
    try {
      rawVerbosity = JSON.parse(await readFile(path.resolve(workspace, base.configFile), 'utf8'))?.verbosity
    } catch {
      rawVerbosity = undefined
    }
  }
  for (const [key, value] of Object.entries(merged ?? {})) {
    // Явное общее verbosity=full совпадает с умолчанием, но остаётся значением common.
    if (key === 'verbosity' && rawVerbosity !== undefined && rawVerbosity !== null) {
      common[key] = rawVerbosity
      continue
    }
    // Значение совпало с базой — оно из конфига плагина, а не общее.
    if (key in base && JSON.stringify(value) === JSON.stringify(base[key])) continue
    // `roles` в базе — умолчание `auto`: заданным его не считаем.
    if (key === 'roles' && value === KEY_DEFAULT.roles) continue
    common[key] = value
  }
  const specState = typeof specDir === 'string' && specDir !== '' ? await readSpecState(specDir) : {}
  return { defaults: withoutDefaults(base), common, specState }
}

/** Каталог активной спеки из состояния сессии: undefined, если отвечать некому. */
export function specDirOfState(workspace, config, specState) {
  const spec = typeof specState?.spec === 'string' ? specState.spec.trim() : ''
  if (spec === '') return undefined
  const dir = path.resolve(workspace, config.specsDir ?? 'context/spec', spec)
  // `../` в состоянии не выводит запись за каталог спек.
  if (!existsSync(dir)) return undefined
  return dir
}
