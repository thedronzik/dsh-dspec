/**
 * PROJECT.md: разделы, бюджет, свежесть и отпечаток.
 * projectState, checkProjectText, missingProjectPaths, projectFile и artifactsHash.
 */

import assert from 'node:assert/strict'
import { existsSync, utimesSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { artifactsHash, buildStageMessage } from '../../lib/index.js'
import {
  checkProjectText,
  legacyProjectFile,
  missingProjectPaths,
  projectFile,
  projectReport,
  projectState,
} from '../../lib/project.js'

/**
 * Набор тестов: projectState, checkProjectText, missingProjectPaths, projectFile и artifactsHash.
 * @param {{ test: (label: string, fn: () => unknown) => Promise<void>, tmp: string }} ctx
 */
export async function run({ test, tmp }) {
  await test('projectState: отсутствует, в бюджете и сверх предела', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dspec-project-'))
    try {
      await mkdir(path.join(dir, 'context', 'spec'), { recursive: true })
      assert.equal(projectState(dir, 'context/spec', {}).level, 'missing')

      const file = projectFile(dir)
      await writeFile(file, [
        '# Проект',
        '- **Стек:** Node 22',
        '- **Проверка:** `node test/verify.mjs`',
        '- **Структура:** `lib/`, `test/`',
        '- **Конвенции:** ES-модули',
        '- **Не делать:** не трогать `node_modules`',
      ].join('\n'))
      const ok = projectState(dir, 'context/spec', {})
      assert.equal(ok.exists, true)
      assert.notEqual(ok.level, 'missing')
      assert.equal(projectReport({ ...ok, level: 'ok' }), '')

      const over = projectState(dir, 'context/spec', { projectMaxLines: 2, projectMaxBytes: 2 })
      assert.equal(over.level, 'over')
      assert.match(projectReport(over), /сверх бюджета/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('checkProjectText и missingProjectPaths: плейсхолдеры и битые пути', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dspec-paths-'))
    try {
      await mkdir(path.join(dir, 'context', 'spec'), { recursive: true })
      await mkdir(path.join(dir, 'lib'), { recursive: true })
      await writeFile(path.join(dir, 'lib', 'index.js'), '// код')
      const text = [
        '# Проект',
        '- **Стек:** {{STACK}}',
        '- **Проверка:** `lib/index.js`',
        '- **Структура:** `lib/index.js`, `lib/nope.js`',
        '- **Конвенции:** —',
        '- **Не делать:** —',
      ].join('\n')
      const problems = checkProjectText(text)
      assert.ok(problems.some((problem) => /заготовки/.test(problem)), problems.join('; '))
      // Угловые скобки — обычный текст, заготовкой не считаются.
      const angle = text.replace('{{STACK}}', '<язык>')
      assert.deepEqual(checkProjectText(angle), [])
      // Корректный раздел «Стек» не должен считаться отсутствующим.
      assert.ok(!problems.some((problem) => /нет раздела/.test(problem)), problems.join('; '))
      const missing = missingProjectPaths(text, dir)
      assert.deepEqual(missing.missing, ['lib/nope.js'])
      assert.equal(missing.checked, 2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('checkProjectText: структура и продуктовые границы технической карты', () => {
    const valid = [
      '# Проект',
      '',
      '- **Стек:** JavaScript, Node.js >=22 — `package.json`',
      '- **Проверка:** `npm test` — `package.json`',
      '- **Структура:** `lib/`, `test/`',
      '- **Конвенции:** ESM, `не определено`',
      '- **Не делать:** не трогать `node_modules`',
    ].join('\n')
    assert.deepEqual(checkProjectText(valid), [])
    assert.deepEqual(checkProjectText(valid.split('\n').slice(2).join('\n')), [], 'заголовок необязателен')

    const base = valid.split('\n')
    const replace = (index, value) => base.map((line, i) => (i === index ? value : line)).join('\n')
    const reject = (text, pattern, label) => {
      const problems = checkProjectText(text)
      assert.ok(problems.length > 0, `${label}: нет замечаний`)
      if (pattern !== undefined) assert.ok(problems.some((problem) => pattern.test(problem)), `${label}: ${problems.join('; ')}`)
    }
    // Лишние и недопустимые разделы, строки и заголовки.
    reject(replace(2, '- **Требования:** экспорт отчёта'), /недопустимый раздел|нет раздела/, 'продуктовый раздел')
    reject(`${valid}\n- **Приоритеты:** высокий`, /недопустимый раздел/, 'лишний раздел')
    reject(`${valid}\n## План`, /лишний заголовок/, 'лишний заголовок')
    reject(`${valid}\nПродуктовые требования живут в спеке.`, /лишняя строка/, 'лишняя строка')
    reject(replace(2, '- **Стек:** Node\n- **Стек:** другой'), /повторяется/, 'повтор раздела')
    reject(replace(4, '- **Конвенции:**'), /пустой раздел/, 'пустой раздел')
    reject(base.slice(0, 5).join('\n'), /нет раздела/, 'нет раздела')
    // Продуктовые поля, история, планы и нестабильные значения.
    const markers = [
      ['FR-001', /маркеры требований/],
      ['AC-001', /маркеры требований/],
      ['T-001', /маркеры требований/],
      ['Slice 1', /маркеры требований/],
      ['roadmap и приоритеты', /продуктовые требования/],
      ['очередь и статусы работ', /продуктовые требования/],
      ['продуктовое решение и история решений', /продуктовые требования/],
      ['Спека 026', /ссылка на спеку/],
      ['TODO', /заготовки, история/],
      ['2.0.0', /версия пакета/],
      ['2026-12-28', /дата/],
      ['437 тестов', /счётчик тестов/],
      ['9/9', /счётчик тестов/],
    ]
    for (const [marker, pattern] of markers) {
      reject(replace(5, `- **Конвенции:** ${marker}`), pattern, marker)
    }
    // Проверяемые технические факты и неизвестное значение допустимы.
    assert.deepEqual(checkProjectText(replace(5, '- **Конвенции:** Node.js >=22, `npm test`, `package.json`, не определено')), [])
  })

    await test('projectFile: корень по умолчанию и свой путь', () => {
    assert.equal(projectFile('/ws'), path.resolve('/ws', 'PROJECT.md'))
    assert.equal(projectFile('/ws', { projectFile: 'docs/PROJECT.md' }), path.resolve('/ws', 'docs/PROJECT.md'))
  })

  await test('projectState: старый PROJECT.md как fallback', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dspec-legacy-'))
    try {
      await mkdir(path.join(dir, 'context', 'spec'), { recursive: true })
      await writeFile(legacyProjectFile(dir, 'context/spec'), '# Проект\n- **Стек:** x\n')
      const state = projectState(dir, 'context/spec', {})
      assert.equal(state.exists, true)
      assert.equal(state.legacy, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('PROJECT.md описывает фактический код', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
    const text = await readFile(path.join(root, 'PROJECT.md'), 'utf8')
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    assert.equal(text.includes(pkg.version), false, `PROJECT.md не должен содержать версию пакета ${pkg.version}`)
    assert.ok(text.includes(pkg.scripts.test), 'PROJECT.md должен содержать фактическую команду npm test')
    const problems = checkProjectText(text)
    assert.deepEqual(problems, [], `checkProjectText: ${problems.join('; ')}`)
    assert.doesNotMatch(text, /плагин|plugin/iu, 'в карте не должно быть упоминаний сторонних плагинов')
    const paths = [...text.matchAll(/`(lib\/[^`]+\.js)`/g)].map((match) => match[1])
    assert.ok(paths.length >= 5, 'в PROJECT.md перечислены модули lib/')
    const missing = paths.filter((rel) => !existsSync(path.join(root, rel)))
    assert.deepEqual(missing, [], `в PROJECT.md пути, которых нет: ${missing.join(', ')}`)
    const broken = missingProjectPaths(text, root)
    assert.deepEqual(broken.missing, [], `в PROJECT.md битые пути: ${broken.missing.join(', ')}`)
  })

  await test('plan: PROJECT.md из корня, а не из specsDir', async () => {
    const message = await buildStageMessage({
      stage: 'plan',
      specDir: 'context/spec/001-demo',
      topic: 'Демо',
      specsDir: 'docs/specs',
    })
    assert.match(message, /PROJECT\.md/)
    assert.doesNotMatch(message, /docs\/specs\/PROJECT\.md/)
  })
}
