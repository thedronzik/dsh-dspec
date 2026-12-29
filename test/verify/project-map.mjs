/**
 * Проектная карта: детерминизм, отсутствие абсолютных путей и времени,
 * инвалидация по содержимому, порог архитектуры, quick-режим.
 */

import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { makeTestDir } from '../tmp.mjs'
import { ensureProjectMap, projectMapDiagnostics } from '../../lib/project-map-sync.js'
import { readProjectMap } from '../../lib/project-map.js'

async function workspace(prefix) {
  const dir = await makeTestDir(prefix)
  await mkdir(path.join(dir, 'lib'), { recursive: true })
  await mkdir(path.join(dir, 'test'), { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', main: 'lib/a.js', scripts: { test: 'node test/a.mjs' } }))
  await writeFile(path.join(dir, 'lib', 'a.js'), "import x from './b.js'\nexport function alpha() { return x }\n")
  await writeFile(path.join(dir, 'test', 'a.mjs'), "import { alpha } from '../lib/a.js'\n")
  return dir
}

export async function run({ test }) {
  await test('projectMap: детерминирован, без абсолютных путей и времени, неполнота явная', async () => {
    const dir = await workspace('dspec-map-')
    try {
      await writeFile(path.join(dir, 'mystery.xyz'), 'binary-ish\u0000data')
      const first = ensureProjectMap(dir, { config: {} })
      assert.equal(first.rebuilt, true)
      const map1 = await readFile(path.join(dir, '.dspec', 'map.json'), 'utf8')
      assert.equal(map1.includes(dir), false, 'в карте абсолютный путь')
      assert.equal(map1.includes(path.sep === '\\' ? dir.replace(/\\/gu, '/') : dir), false)
      const map = readProjectMap(dir)
      assert.ok(map.files.some((file) => file.path === 'mystery.xyz' && file.incomplete === true))
      assert.ok(map.files.every((file) => !path.isAbsolute(file.path)))
      const second = ensureProjectMap(dir, { config: {} })
      assert.equal(second.rebuilt, false)
      assert.equal(await readFile(path.join(dir, '.dspec', 'map.json'), 'utf8'), map1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('projectMap: инвалидируется содержимым, а не mtime', async () => {
    const dir = await workspace('dspec-map-inv-')
    try {
      ensureProjectMap(dir, { config: {} })
      const file = path.join(dir, 'lib', 'a.js')
      const before = (await stat(file)).mtimeMs
      await utimes(file, new Date(before + 60_000), new Date(before + 60_000))
      const same = ensureProjectMap(dir, { config: { mapThreshold: 100 } })
      assert.equal(same.rebuilt, false, 'mtime изменил карту')
      await writeFile(file, 'export function beta() {}\n')
      const changed = ensureProjectMap(dir, { config: { mapThreshold: 100 } })
      assert.equal(changed.rebuilt, true)
      const map = readProjectMap(dir)
      assert.ok(map.files.find((item) => item.path === 'lib/a.js').hash.length === 64)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('projectMap: архитектура только от порога, quick её не создаёт и удаляет', async () => {
    const dir = await workspace('dspec-map-arch-')
    try {
      const small = ensureProjectMap(dir, { config: { mapThreshold: 40 } })
      assert.equal(small.files < 40, true)
      assert.equal(existsSync(path.join(dir, 'context', 'architecture.md')), false)
      const big = ensureProjectMap(dir, { config: { mapThreshold: 1 } })
      assert.equal(big.architecture, 'created')
      const text = await readFile(path.join(dir, 'context', 'architecture.md'), 'utf8')
      assert.match(text, /# Архитектура проекта/u)
      assert.match(text, /Точки входа/u)
      assert.equal(text.includes(dir), false)
      const again = ensureProjectMap(dir, { config: { mapThreshold: 1 } })
      assert.equal(again.architecture, 'kept')
      const removed = ensureProjectMap(dir, { config: { mapThreshold: 1 }, quick: true })
      assert.equal(removed.skipped, true)
      ensureProjectMap(dir, { config: { mapThreshold: 100 } })
      assert.equal(existsSync(path.join(dir, 'context', 'architecture.md')), false)
      const diagnostics = projectMapDiagnostics(dir, {})
      assert.equal(diagnostics.exists, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
