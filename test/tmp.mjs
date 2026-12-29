/**
 * Единый корень временных файлов тестов dspec.
 * По умолчанию — `dsh-dspec-tests/` внутри системного temp, путь можно
 * переопределить переменной DSPEC_TEST_TMP. На один запуск создаётся
 * отдельный каталог `run-*`, чтобы параллельные прогоны не мешали друг другу.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const BASE = process.env.DSPEC_TEST_TMP
  ? path.resolve(process.env.DSPEC_TEST_TMP)
  : path.join(os.tmpdir(), 'dsh-dspec-tests')

let rootPromise

/** Корень текущего запуска тестов; создаётся один раз на процесс. */
export async function testTempRoot() {
  if (rootPromise === undefined) {
    rootPromise = (async () => {
      await mkdir(BASE, { recursive: true })
      return mkdtemp(path.join(BASE, 'run-'))
    })()
  }
  return rootPromise
}

/** Уникальный каталог стенда внутри корня текущего запуска. */
export async function makeTestDir(prefix = 'test-') {
  const root = await testTempRoot()
  return mkdtemp(path.join(root, prefix))
}

/** Удаляет корень текущего запуска вместе с оставшимися стендами. */
export async function cleanupTestTempRoot() {
  if (rootPromise === undefined) return
  const pending = rootPromise
  rootPromise = undefined
  await rm(await pending, { recursive: true, force: true })
}
