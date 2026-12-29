/**
 * Пул чтения `dspec_context`: один пакетный read-only запрос к файлам
 * workspace. Возвращает текст с номерами строк и sha256, явно отмечает
 * `missing`, `changed`, `omitted`; лимиты не обрезают молча. Содержимое между
 * вызовами не кешируется — в памяти сессии хранятся только последние хеши.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

export const CONTEXT_LIMITS = Object.freeze({ files: 12, bytes: 32 * 1024, lines: 200 })

/** Последние прочитанные версии: sessionId+path → sha256 (без содержимого). */
const lastRead = new Map()

export function resetContextPoolState() {
  lastRead.clear()
}

function limitsOf(config = {}) {
  const number = (value, fallback) => {
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
  }
  return {
    files: number(config.contextMaxFiles, CONTEXT_LIMITS.files),
    bytes: number(config.contextMaxBytes, CONTEXT_LIMITS.bytes),
    lines: number(config.contextMaxLines, CONTEXT_LIMITS.lines),
  }
}

function isWithin(root, child) {
  const rel = path.relative(root, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function canonical(pathname) {
  try {
    return realpathSync.native(pathname)
  } catch {
    return pathname
  }
}

function relativeTo(workspace, file) {
  return path.relative(workspace, file).split(path.sep).join('/')
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function decodeText(buffer) {
  if (buffer.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return undefined
  }
}

/** Найти диапазон объявления символа; fallback — полный файл с changed. */
export function symbolRange(lines, symbol) {
  const clean = String(symbol ?? '').trim()
  if (clean === '') return undefined
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const declaration = new RegExp(`(?:export\\s+)?(?:async\\s+)?(?:function|class|const|let|var|def|func|interface|type)\\s+${escaped}\\b`, 'u')
  const start = lines.findIndex((line) => declaration.test(line))
  if (start === -1) return undefined
  const startLine = lines[start]
  const braces = (startLine.match(/\{/gu) ?? []).length - (startLine.match(/\}/gu) ?? []).length
  if (braces <= 0) {
    // Python/одиночное объявление: до строки с меньшим отступом или пустой.
    const indent = (startLine.match(/^\s*/u)?.[0] ?? '').length
    let end = start
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '') break
      if ((line.match(/^\s*/u)?.[0] ?? '').length <= indent) break
      if (/^\s*(?:const|let|var|function|class|def|func|interface|type)\b/u.test(line)) break
      end = index
    }
    return { from: start + 1, to: end + 1 }
  }
  let balance = braces
  let end = start
  for (let index = start + 1; index < lines.length && balance > 0; index += 1) {
    const line = lines[index]
    balance += (line.match(/\{/gu) ?? []).length - (line.match(/\}/gu) ?? []).length
    end = index
  }
  return { from: start + 1, to: Math.min(end + 1, lines.length) }
}

function elementError(element, index) {
  if (element === null || typeof element !== 'object' || Array.isArray(element)) return `elements[${index}]: ожидается объект`
  if (typeof element.path !== 'string' || element.path.trim() === '') return `elements[${index}]: нет path`
  if (typeof element.reason !== 'string' || element.reason.trim() === '') return `elements[${index}]: нет reason`
  if (!Array.isArray(element.refs) || element.refs.length === 0) return `elements[${index}]: нет refs`
  if (element.symbol !== undefined && (typeof element.symbol !== 'string' || element.symbol.trim() === '')) return `elements[${index}]: пустой symbol`
  if (element.range !== undefined) {
    if (!Array.isArray(element.range) || element.range.length !== 2
      || !Number.isInteger(element.range[0]) || !Number.isInteger(element.range[1])
      || element.range[0] < 1 || element.range[1] < element.range[0]) {
      return `elements[${index}]: range должен быть [from,to] с 1 <= from <= to`
    }
  }
  if (element.symbol !== undefined && element.range !== undefined) return `elements[${index}]: укажите symbol или range, не оба`
  return ''
}

/**
 * Прочитать пул. Всегда возвращает структуру, не бросает на ошибках файлов.
 * @returns {{ items: Array<object>, omitted: Array<{index:number,path:string,reason:string,message?:string}> }}
 */
export function readContextPool(workspace, elements, { config = {}, sessionId = '' } = {}) {
  const root = canonical(path.resolve(workspace))
  const limits = limitsOf(config)
  const items = []
  const omitted = []
  const cache = new Map()
  let filesRead = 0
  const entries = Array.isArray(elements) ? elements : []
  for (let index = 0; index < entries.length; index += 1) {
    const element = entries[index]
    const invalid = elementError(element, index)
    if (invalid !== '') {
      items.push({ index, path: '', missing: false, changed: false, omitted: 'invalid', error: invalid })
      omitted.push({ index, path: '', reason: 'invalid', message: invalid })
      continue
    }
    const rawPath = String(element.path)
    const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath)
    const target = canonical(resolved)
    if (!isWithin(root, target)) {
      const entry = { index, path: rawPath, missing: false, changed: false, omitted: 'outside', error: 'путь вне workspace' }
      items.push(entry)
      omitted.push({ index, path: rawPath, reason: 'outside', message: entry.error })
      continue
    }
    if (!existsSync(target)) {
      items.push({ index, path: relativeTo(root, target), missing: true, changed: false, omitted: '', sha256: '' })
      continue
    }
    let stat
    try {
      stat = statSync(target)
    } catch {
      items.push({ index, path: relativeTo(root, target), missing: true, changed: false, omitted: '', sha256: '' })
      continue
    }
    if (!stat.isFile()) {
      items.push({ index, path: relativeTo(root, target), missing: false, changed: false, omitted: 'not-file', error: 'не обычный файл' })
      omitted.push({ index, path: relativeTo(root, target), reason: 'not-file', message: 'не обычный файл' })
      continue
    }
    const key = target
    let cached = cache.get(key)
    if (cached === undefined) {
      if (filesRead >= limits.files) {
        const rel = relativeTo(root, target)
        items.push({ index, path: rel, missing: false, changed: false, omitted: 'count', error: `лимит файлов ${limits.files}` })
        omitted.push({ index, path: rel, reason: 'count', message: `лимит файлов ${limits.files}` })
        continue
      }
      filesRead += 1
      if (stat.size > limits.bytes) {
        cached = { omitted: 'bytes', error: `размер ${stat.size} Б больше предела ${limits.bytes} Б` }
        cache.set(key, cached)
      } else {
        let buffer
        try {
          buffer = readFileSync(target)
        } catch {
          cached = { missing: true }
          cache.set(key, cached)
        }
        if (cached === undefined) {
          const text = decodeText(buffer)
          const hash = sha256(buffer)
          const sessionKey = `${sessionId}\u0000${target}`
          const previous = lastRead.get(sessionKey)
          lastRead.set(sessionKey, hash)
          const changedByHash = previous !== undefined && previous !== hash
          const repeatedByHash = previous !== undefined && previous === hash
          cached = { text, hash, changedByHash, repeatedByHash }
          cache.set(key, cached)
        }
      }
    }
    const rel = relativeTo(root, target)
    if (cached.missing === true) {
      items.push({ index, path: rel, missing: true, changed: false, omitted: '', sha256: '' })
      continue
    }
    if (cached.omitted !== undefined) {
      items.push({ index, path: rel, missing: false, changed: false, omitted: cached.omitted, error: cached.error })
      omitted.push({ index, path: rel, reason: cached.omitted, message: cached.error })
      continue
    }
    if (cached.text === undefined) {
      items.push({ index, path: rel, missing: false, changed: false, omitted: 'binary', error: 'бинарный или не UTF-8 файл' })
      omitted.push({ index, path: rel, reason: 'binary', message: 'бинарный или не UTF-8 файл' })
      continue
    }
    if (typeof element.expectedSha256 === 'string' && element.expectedSha256 !== '' && element.expectedSha256 !== cached.hash) {
      cached.changedByHash = true
    }
    const allLines = cached.text.replace(/\r\n/gu, '\n').split('\n')
    if (allLines.length > 0 && allLines.at(-1) === '') allLines.pop()
    let range = null
    let changed = cached.changedByHash
    if (Array.isArray(element.range)) {
      if (element.range[1] > allLines.length) {
        const entry = { index, path: rel, sha256: cached.hash, missing: false, changed: true, omitted: 'range', error: `строки ${element.range[0]}–${element.range[1]} вне файла (${allLines.length})` }
        items.push(entry)
        omitted.push({ index, path: rel, reason: 'range', message: entry.error })
        continue
      }
      range = { from: element.range[0], to: element.range[1] }
    } else if (element.symbol !== undefined) {
      range = symbolRange(allLines, element.symbol)
      if (range === undefined) {
        changed = true
        range = { from: 1, to: allLines.length }
      }
    } else {
      range = { from: 1, to: allLines.length }
    }
    const selected = []
    let bytes = 0
    for (let line = range.from; line <= range.to; line += 1) {
      const textLine = allLines[line - 1] ?? ''
      bytes += Buffer.byteLength(textLine, 'utf8') + 1
      selected.push({ n: line, text: textLine })
    }
    if (selected.length > limits.lines || bytes > limits.bytes) {
      const reason = selected.length > limits.lines ? 'lines' : 'bytes'
      const error = reason === 'lines'
        ? `нужно ${selected.length} строк, предел ${limits.lines}`
        : `нужно ${bytes} Б, предел ${limits.bytes}`
      const entry = { index, path: rel, sha256: cached.hash, missing: false, changed, omitted: reason, error }
      items.push(entry)
      omitted.push({ index, path: rel, reason, message: error })
      continue
    }
    items.push({
      index,
      path: rel,
      sha256: cached.hash,
      missing: false,
      changed,
      repeated: cached.repeatedByHash === true,
      omitted: '',
      range,
      lines: selected,
    })
  }
  return { items, omitted }
}

/** Компактный текст для модели: номера строк, sha и флаги, без обрезания молча. */
export function renderContextPool(result) {
  const lines = []
  for (const item of result.items ?? []) {
    if (item.missing === true) {
      lines.push(`## ${item.path} — missing`)
      continue
    }
    const flags = [
      item.changed ? 'changed' : '',
      item.omitted !== '' ? `omitted:${item.omitted}` : '',
    ].filter(Boolean).join(' ')
    lines.push(`## ${item.path}${item.sha256 ? ` sha256:${item.sha256.slice(0, 16)}` : ''}${flags ? ` [${flags}]` : ''}`)
    if (item.error !== undefined) lines.push(`(${item.error})`)
    if (Array.isArray(item.lines)) {
      for (const line of item.lines) lines.push(`${String(line.n).padStart(4, ' ')}: ${line.text}`)
    }
  }
  if (result.omitted.length > 0) {
    lines.push('', 'Отложено в следующий пакет:')
    for (const item of result.omitted) lines.push(`- elements[${item.index}] ${item.path}: ${item.reason}${item.message ? ` (${item.message})` : ''}`)
  }
  return lines.join('\n')
}
