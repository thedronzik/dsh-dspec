/**
 * Производная карта `context/architecture.md` из индекса проекта.
 *
 * Это представление индекса и манифестов, а не доказательство поведения кода.
 * Синтез детерминирован: без времени, абсолютных путей и случайного порядка.
 */

import { createHash } from 'node:crypto'
import path from 'node:path'
import { readFileSync } from 'node:fs'

import { ARCHITECTURE_FILE, MAP_GENERATOR_VERSION, stableJson, projectContractOf } from './project-map.js'

function dirsOf(files) {
  const byDir = new Map()
  for (const file of files) {
    const dir = path.posix.dirname(file.path)
    const key = dir === '.' ? '.' : dir.split('/')[0]
    if (!byDir.has(key)) byDir.set(key, { files: 0, sources: 0, tests: 0 })
    const item = byDir.get(key)
    item.files += 1
    if (file.kind === 'source') item.sources += 1
    if (file.kind === 'test') item.tests += 1
  }
  return [...byDir.entries()].sort(([a], [b]) => a.localeCompare(b))
}

function entryPoints(workspace, files) {
  const out = new Set()
  const packageFile = path.resolve(workspace, 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(packageFile, 'utf8'))
    if (typeof pkg.main === 'string') out.add(pkg.main.replace(/^\.\//u, ''))
    if (pkg.bin !== null && typeof pkg.bin === 'object') {
      for (const value of Object.values(pkg.bin)) if (typeof value === 'string') out.add(value.replace(/^\.\//u, ''))
    }
    if (typeof pkg.bin === 'string') out.add(pkg.bin.replace(/^\.\//u, ''))
    if (pkg.dsh?.bundle?.patch !== undefined) out.add(String(pkg.dsh.bundle.patch))
    if (pkg.dsh?.client !== undefined) {
      for (const name of files) if (name.path === 'client.js') out.add('client.js')
    }
    if (pkg.exports !== null && typeof pkg.exports === 'object') {
      for (const value of Object.values(pkg.exports)) if (typeof value === 'string') out.add(value.replace(/^\.\//u, ''))
    }
  } catch {
    // манифеста нет — точек входа из него нет
  }
  return [...out].filter((file) => files.some((item) => item.path === file)).sort()
}

function importsEdges(files) {
  const edges = []
  for (const file of files) {
    for (const target of file.imports ?? []) {
      if (target.startsWith('.')) edges.push(`${file.path} → ${target}`)
    }
  }
  return edges.slice(0, 40)
}

/** Текст архитектурной карты и его digest. */
export function renderArchitecture(map, workspace, config = {}, files = map.files) {
  const projectContract = projectContractOf(workspace)
  const lines = [
    '# Архитектура проекта',
    '',
    `<!-- dspec:architecture generator=${MAP_GENERATOR_VERSION} inputs=${createHash('sha256').update(stableJson(files.map((f) => [f.path, f.hash]))).digest('hex').slice(0, 16)} -->`,
    '',
    'Производная карта индекса `.dspec/map.json`; источник истины — код и PROJECT.md. Содержимое файлов всегда читается заново.',
    '',
    '## Границы',
    '',
    '| Каталог | Файлов | Исходников | Тестов |',
    '|---|---:|---:|---:|',
    ...dirsOf(files).map(([dir, value]) => `| ${dir} | ${value.files} | ${value.sources} | ${value.tests} |`),
    '',
    '## Точки входа',
    '',
    ...(entryPoints(workspace, files).length === 0
      ? ['- точки входа в манифестах не заданы']
      : entryPoints(workspace, files).map((file) => `- \`${file}\``)),
    '',
    '## Поток данных (импорты верхнего уровня)',
    '',
    ...(importsEdges(files).length === 0 ? ['- явных относительных импортов не найдено'] : importsEdges(files).map((edge) => `- ${edge}`)),
    '',
    '## Тесты',
    '',
    ...(files.filter((file) => file.kind === 'test').length === 0
      ? ['- тестовых файлов в индексе нет']
      : files.filter((file) => file.kind === 'test').slice(0, 40).map((file) => `- \`${file.path}\``)),
    '',
    '## Контракт проекта',
    '',
    ...Object.entries(projectContract).filter(([key, value]) => typeof value !== 'object').sort(([a], [b]) => a.localeCompare(b)).map(([name, hash]) => `- \`${name}\`: ${String(hash).slice(0, 12)}`),
    Object.keys(projectContract.scripts ?? {}).length === 0
      ? '- команды в манифесте не заданы'
      : `- команды: ${Object.keys(projectContract.scripts).sort().map((name) => `\`${name}\``).join(', ')}`,
    '',
    '## Неполнота индекса',
    '',
    ...(map.incomplete?.length > 0
      ? map.incomplete.slice(0, 20).map((file) => `- \`${file}\` — язык не распознан или файл бинарный`)
      : ['- индекс полный для распознанных языков']),
    '',
  ]
  const text = lines.join('\n')
  const hash = createHash('sha256').update(text).digest('hex')
  return { text, hash, path: ARCHITECTURE_FILE }
}
