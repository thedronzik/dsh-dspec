/**
 * Контракт ответа: схема блоков, цитата и итоговая строка проверяются
 * механически, а не только просьбой в промпте.
 */

import assert from 'node:assert/strict'

import { checkResponse } from '../../lib/index.js'

/** Валидный ответ build: итог, свой блок, проверка, цитата и done. */
const VALID = [
  '## Итог',
  'Прогресс: слайсы 1/1, задачи 1/1, FR 1, AC 1',
  'Сделано.',
  '',
  '## Изменения',
  '- `lib/x.js`',
  '',
  '## Проверка',
  '| Что проверено | Чем | Факт |',
  '|---|---|---|',
  '| AC-001 | `node test` | OK |',
  '',
  '> ◆ 001-demo · working · Демо',
  '> **gates** Г1',
  '✓ build: done',
].join('\n')

/**
 * Набор тестов: валидный ответ и типовые поломки.
 * @param {{ test: (label: string, fn: () => unknown) => Promise<void> }} ctx
 */
export async function run({ test }) {
  await test('checkResponse: валидный ответ build проходит', () => {
    assert.deepEqual(checkResponse(VALID, { stage: 'build', progress: 'Прогресс: слайсы 1/1' }), { ok: true, problems: [] })
  })

  await test('checkResponse: нет таблицы проверки, блока этапа и итоговой строки', () => {
    const result = checkResponse('## Итог\n\nСделано.\n\n> ◆ 001-demo · working · Демо', { stage: 'build' })
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /## Изменения/)
    assert.match(result.problems.join('; '), /Что проверено/)
    assert.match(result.problems.join('; '), /build: done/)
  })

  await test('checkResponse: прогресс и заготовки проверяются', () => {
    const noProgress = checkResponse(VALID.replace('Прогресс: слайсы 1/1, задачи 1/1, FR 1, AC 1', 'Прогресс: нет'), { stage: 'build', progress: 'Прогресс: слайсы 1/1' })
    assert.match(noProgress.problems.join('; '), /нет строки/)
    const placeholders = checkResponse(VALID.replace('Сделано.', 'Сделано {{TODO}}.'), { stage: 'build' })
    assert.match(placeholders.problems.join('; '), /заготовки/)
  })

  await test('checkResponse: блокировка с реальной причиной принимается, пустая — нет', () => {
    const blocked = VALID.replace('✓ build: done', '■ build: blocked — тесты упали')
    assert.deepEqual(checkResponse(blocked, { stage: 'build' }), { ok: true, problems: [] })
    const empty = checkResponse(VALID.replace('✓ build: done', '■ build: blocked — '), { stage: 'build' })
    assert.equal(empty.ok, false)
    assert.match(empty.problems.join('; '), /нет причины/)
  })

  await test('checkResponse: brief без проблем и с Прогресс:', () => {
    const brief = [
      '## Итог',
      'Прогресс: слайсы 1/1, задачи 1/1, FR 1, AC 1',
      'Сделано.',
      '',
      '✓ build: done',
    ].join('\n')
    assert.deepEqual(checkResponse(brief, { stage: 'build', progress: 'Прогресс: слайсы 1/1', verbosity: 'brief' }), { ok: true, problems: [] })
    const noProgress = checkResponse(brief.replace('Прогресс: слайсы 1/1, задачи 1/1, FR 1, AC 1', 'Сделано.'), { stage: 'build', progress: 'Прогресс: слайсы 1/1', verbosity: 'brief' })
    assert.match(noProgress.problems.join('; '), /нет строки/)
    const noSummary = checkResponse('Сделано.\n\n✓ build: done', { stage: 'build', verbosity: 'brief' })
    assert.match(noSummary.problems.join('; '), /## Итог/)
  })

  await test('checkResponse: brief сохраняет короткие блоки проблем и не дублирует полный формат', () => {
    const briefProblems = [
      '## Итог',
      'Прогресс: слайсы 1/1',
      'Не готово: FAIL AC-001, NOT TESTED AC-002.',
      '',
      '## Пробелы',
      '- AC-001: FAIL — тест не прошёл',
      '- AC-002: NOT TESTED — нет стенда',
      '',
      '## Риски',
      '- Нужен ответ человека.',
      '',
      '## Ответ на запрос',
      '- [NEEDS CLARIFICATION: нужен ли стенд?]',
      '',
      '■ build: blocked — FAIL AC-001',
    ].join('\n')
    assert.deepEqual(checkResponse(briefProblems, { stage: 'build', verbosity: 'brief' }), { ok: true, problems: [] })
    const doneWithFail = checkResponse(briefProblems.replace('■ build: blocked — FAIL AC-001', '✓ build: done'), { stage: 'build', verbosity: 'brief' })
    assert.match(doneWithFail.problems.join('; '), /не отражены как блокировка/)
    const fullTable = '## Итог\n\nСделано.\n\n## Проверка\n| Что проверено | Чем | Факт |\n|---|---|---|\n| AC-001 | test | OK |\n\n✓ build: done'
    const tableResult = checkResponse(fullTable, { stage: 'build', verbosity: 'brief' })
    assert.equal(tableResult.ok, false)
    assert.match(tableResult.problems.join('; '), /лишний блок ## Проверка/)
    assert.match(tableResult.problems.join('; '), /таблица проверки/)
    const withChanges = '## Итог\n\nСделано.\n\n## Изменения\n- x\n\n✓ build: done'
    assert.match(checkResponse(withChanges, { stage: 'build', verbosity: 'brief' }).problems.join('; '), /лишний блок ## Изменения/)
    const emptyReason = '## Итог\n\nНет.\n\n■ build: blocked — '
    assert.match(checkResponse(emptyReason, { stage: 'build', verbosity: 'brief' }).problems.join('; '), /нет причины/)
    const withQuote = '## Итог\n\nСделано.\n\n> ◆ 001-demo · working · Демо\n✓ build: done'
    assert.match(checkResponse(withQuote, { stage: 'build', verbosity: 'brief' }).problems.join('; '), /цитата этапа/)
  })

  await test('checkResponse: minimal без проблем и с сохранением проблем', () => {
    assert.deepEqual(checkResponse('✓ build: done', { stage: 'build', verbosity: 'minimal' }), { ok: true, problems: [] })
    assert.deepEqual(checkResponse('✓ build: done', { stage: 'build', progress: 'Прогресс: слайсы 1/1', verbosity: 'minimal' }), { ok: true, problems: [] })
    const blocked = [
      '■ build: blocked — FAIL AC-001',
      'FAIL AC-001: тест не прошёл; см. verification-report.md',
    ].join('\n')
    assert.deepEqual(checkResponse(blocked, { stage: 'build', verbosity: 'minimal' }), { ok: true, problems: [] })
    const question = [
      '■ plan: blocked — нужен ответ человека',
      '[NEEDS CLARIFICATION: какой режим нужен?] см. functional-spec.md',
    ].join('\n')
    assert.deepEqual(checkResponse(question, { stage: 'plan', verbosity: 'minimal' }), { ok: true, problems: [] })
    assert.match(checkResponse('■ build: blocked — FAIL AC-001\nFAIL AC-001 упал', { stage: 'build', verbosity: 'minimal' }).problems.join('; '), /ссылки на артефакт/)
    assert.match(checkResponse('■ build: blocked — \nсм. verification-report.md', { stage: 'build', verbosity: 'minimal' }).problems.join('; '), /нет причины/)
    assert.match(checkResponse('■ build: blocked — FAIL AC-001', { stage: 'build', verbosity: 'minimal' }).problems.join('; '), /после блокировки/)
    assert.match(checkResponse('✓ build: done\nподробности', { stage: 'build', verbosity: 'minimal' }).problems.join('; '), /лишний текст/)
  })

  await test('checkResponse: неизвестный режим отклоняется', () => {
    const result = checkResponse(VALID, { stage: 'build', verbosity: 'verbose' })
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /неизвестный режим/)
  })
}
