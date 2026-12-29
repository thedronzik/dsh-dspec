/**
 * Детерминированный индекс проекта `.dspec/map.json`.
 *
 * Индекс собирает плагин, а не модель. В нём только относительные пути,
 * язык, вид, импорты/экспорты/символы, sha256 содержимого и версия
 * генератора; абсолютных путей и времени нет. Валидность — по хешам
 * входов, не по mtime. Неизвестные языки и бинарники отмечаются `incomplete`.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const MAP_VERSION = 1
export const MAP_GENERATOR_VERSION = 'dspec-map-1'
export const MAP_FILE = '.dspec/map.json'
export const ARCHITECTURE_FILE = 'context/architecture.md'
export const MAP_MAX_BYTES = 512 * 1024

const EXCLUDED_DIRS = new Set([
  '.git', 'node_modules', '.dspec', '.idea', '.openidea', 'dist', 'build', 'coverage',
  '.cache', '.next', '.venv', 'venv', '__pycache__', 'bin', 'obj',
])
const EXCLUDED_PATHS = new Set([ARCHITECTURE_FILE, MAP_FILE])

const LANGUAGES = new Map([
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'],
  ['.jsx', 'jsx'], ['.ts', 'typescript'], ['.tsx', 'tsx'],
  ['.py', 'python'], ['.go', 'go'], ['.cs', 'csharp'], ['.java', 'java'],
  ['.json', 'json'], ['.md', 'markdown'], ['.yml', 'yaml'], ['.yaml', 'yaml'],
  ['.css', 'css'], ['.html', 'html'], ['.ps1', 'powershell'], ['.sh', 'shell'],
  ['.toml', 'toml'], ['.xml', 'xml'], ['.sql', 'sql'], ['.rs', 'rust'],
])

const CODE_LANGUAGES = new Set(['javascript', 'jsx', 'typescript', 'tsx', 'python', 'go', 'csharp', 'java', 'rust'])

function posixRel(workspace, file) {
  return path.relative(workspace, file).split(path.sep).join('/')
}

function isExcludedPath(rel) {
  if (EXCLUDED_PATHS.has(rel)) return true
  if (rel === 'context/spec' || rel.startsWith('context/spec/')) return true
  return rel.split('/').some((part) => EXCLUDED_DIRS.has(part))
}

/** Отсортированный список файлов проекта без исключённых каталогов. */
export function listProjectFiles(workspace) {
  const root = path.resolve(workspace)
  const out = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      const rel = posixRel(root, absolute)
      if (isExcludedPath(rel)) continue
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile()) out.push(rel)
    }
  }
  walk(root)
  return out.sort((a, b) => a.localeCompare(b))
}

function kindOf(rel, language) {
  const lower = rel.toLowerCase()
  if (/^(test|tests|__tests__)\//u.test(lower) || /\.(test|spec)\.[a-z0-9]+$/u.test(lower)) return 'test'
  if (/(^|\/)(package\.json|pyproject\.toml|go\.mod|cargo\.toml|\.gitignore|\.gitattributes)$/u.test(lower)) return 'config'
  if (/^context\//u.test(lower) && lower !== ARCHITECTURE_FILE) return 'doc'
  if (language === 'markdown' || /^(docs|bench|examples)\//u.test(lower)) return 'doc'
  if (language === 'json' || language === 'yaml' || language === 'toml' || language === 'xml') return 'config'
  if (CODE_LANGUAGES.has(language)) return 'source'
  return 'other'
}

function symbolsOf(text, language) {
  const symbols = new Set()
  const patterns = CODE_LANGUAGES.has(language)
    ? [
      /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu,
      /\b(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gu,
      /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gu,
      /\bdef\s+([A-Za-z_][\w]*)/gu,
      /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/gu,
      /\binterface\s+([A-Za-z_$][\w$]*)/gu,
      /\btype\s+([A-Za-z_$][\w$]*)\s*=/gu,
    ]
    : []
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) symbols.add(match[1])
  }
  return [...symbols].sort()
}

function importsOf(text, language) {
  if (!CODE_LANGUAGES.has(language)) return []
  const imports = new Set()
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gu,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /^\s*from\s+([\w.]+)\s+import\s+/gmu,
    /^\s*import\s+([\w.]+)\s*$/gmu,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) imports.add(match[1])
  }
  return [...imports].sort()
}

function exportsOf(text, language) {
  if (!CODE_LANGUAGES.has(language)) return []
  const out = new Set()
  for (const match of text.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gu)) out.add(match[1])
  for (const match of text.matchAll(/\bexport\s*\{([^}]+)\}/gu)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/\s+as\s+|\s+/u)[0]
      if (name !== '') out.add(name)
    }
  }
  return [...out].sort()
}

/** Разобрать один файл: хеш, язык, вид, импорты, экспорты, символы. */
export function parseProjectFile(workspace, rel, previous) {
  const absolute = path.resolve(workspace, rel)
  let stat
  try {
    stat = statSync(absolute)
  } catch {
    return { path: rel, language: 'unknown', kind: 'other', hash: 'missing', incomplete: true }
  }
  if (stat.size > MAP_MAX_BYTES) {
    return { path: rel, language: LANGUAGES.get(path.extname(rel).toLowerCase()) ?? 'unknown', kind: 'other', hash: `size:${stat.size}`, incomplete: true }
  }
  let buffer
  try {
    buffer = readFileSync(absolute)
  } catch {
    return { path: rel, language: 'unknown', kind: 'other', hash: 'unreadable', incomplete: true }
  }
  const hash = createHash('sha256').update(buffer).digest('hex')
  const language = LANGUAGES.get(path.extname(rel).toLowerCase()) ?? 'unknown'
  if (previous !== undefined && previous.hash === hash && previous.language === language) return previous
  const binary = buffer.includes(0) || buffer.length === 0 && stat.size > 0
  let text = ''
  if (!binary) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      // нечитаемый UTF-8 — неполная запись без разбора
    }
  }
  const incomplete = language === 'unknown' || binary || text === ''
  if (incomplete) {
    return { path: rel, language, kind: kindOf(rel, language), hash, ...(incomplete ? { incomplete: true } : {}) }
  }
  return {
    path: rel,
    language,
    kind: kindOf(rel, language),
    hash,
    imports: importsOf(text, language),
    exports: exportsOf(text, language),
    symbols: symbolsOf(text, language),
  }
}

/** Канонический JSON с отсортированными ключами: для детерминированной записи. */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Снимок контрактных входов PROJECT.md (манифесты и команды). */
export function projectContractOf(workspace) {
  const manifests = {}
  for (const name of ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'composer.json']) {
    const file = path.resolve(workspace, name)
    if (!existsSync(file)) continue
    try {
      const buffer = readFileSync(file)
      manifests[name] = createHash('sha256').update(buffer).digest('hex')
      if (name === 'package.json') {
        try {
          const parsed = JSON.parse(buffer.toString('utf8'))
          const scripts = parsed?.scripts !== null && typeof parsed?.scripts === 'object' ? parsed.scripts : {}
          manifests.scripts = Object.fromEntries(Object.entries(scripts).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, String(value)]))
        } catch {
          // битый package.json уже отражён хешем
        }
      }
    } catch {
      manifests[name] = 'unreadable'
    }
  }
  return manifests
}

function readPreviousMap(workspace) {
  try {
    const parsed = JSON.parse(readFileSync(path.resolve(workspace, MAP_FILE), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.version === MAP_VERSION && Array.isArray(parsed.files)) return parsed
  } catch {
    // карты нет или она битая — пересобираем
  }
  return undefined
}

/** Собрать индекс в памяти; неизменные записи переиспользуются по хешу. */
export function buildProjectMap(workspace, { previous } = {}) {
  const old = previous ?? readPreviousMap(workspace)
  const oldByPath = new Map((old?.files ?? []).filter((item) => item !== null && typeof item === 'object').map((item) => [item.path, item]))
  const files = listProjectFiles(workspace).map((rel) => parseProjectFile(workspace, rel, oldByPath.get(rel)))
  const incomplete = files.filter((item) => item.incomplete === true).map((item) => item.path).sort()
  const sameOld = old !== undefined
    && old.generatorVersion === MAP_GENERATOR_VERSION
    && old.files !== undefined
    && stableJson(old.files) === stableJson(files)
  return {
    map: {
      version: MAP_VERSION,
      generatorVersion: MAP_GENERATOR_VERSION,
      complete: incomplete.length === 0,
      files,
      incomplete,
      projectContract: projectContractOf(workspace),
      architecture: old?.architecture ?? null,
    },
    files,
    incomplete,
    changed: !sameOld,
    previous: old,
  }
}

export function readProjectMap(workspace) {
  const previous = readPreviousMap(workspace)
  if (previous === undefined) return undefined
  return previous
}

/** Проверка карты без записи: версия генератора и все хеши входов совпали. */
export function projectMapState(workspace) {
  const saved = readProjectMap(workspace)
  if (saved === undefined) return { exists: false, valid: false, stale: false, map: null }
  const fresh = buildProjectMap(workspace, { previous: saved })
  const valid = !fresh.changed && saved.generatorVersion === MAP_GENERATOR_VERSION
  const architectureExists = existsSync(path.resolve(workspace, ARCHITECTURE_FILE))
  const architectureValid = saved.architecture == null
    ? !architectureExists
    : architectureExists && typeof saved.architecture.hash === 'string'
  return { exists: true, valid, stale: !valid, map: saved, architectureValid }
}

export function writeProjectMap(workspace, map) {
  const file = path.resolve(workspace, MAP_FILE)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

export function removeArchitecture(workspace) {
  const file = path.resolve(workspace, ARCHITECTURE_FILE)
  if (!existsSync(file)) return false
  rmSync(file, { force: true })
  return true
}
