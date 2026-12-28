/**
 * Инварианты настройки verbosity (спека 030, FR-007): режим меняет только
 * финальный ответ модели, а артефакты, проверки, гейты, состояние, прямой вывод
 * команд, внутренние промпты и результаты субагентов остаются прежними.
 * Документация и отсутствие зависимостей других плагинов проверяются здесь же.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { SETTINGS_SPEC, settingsTable } from '../../lib/settings.js'
import { checkReport, checkSpec, checkTasks } from '../../lib/checks.js'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const read = (file) => readFile(path.join(ROOT, file), 'utf8')

const SPEC = [
  '# Functional Specification: Демо',
  '',
  '## 2. Functional Requirements',
  '',
  '### FR-001 — Демо',
  '',
  '- [ ] AC-001 — When включено, then работает.',
  '',
  '## Change Log',
  '',
  '- Спека создана.',
].join('\n')

const TASKS = [
  '- [ ] **Slice 1: Демо [FR-001]**',
  '  - [ ] T-001 — Сделать [Agent: coder]',
  '  - [ ] T-002 — Тест [Agent: reviewer]',
].join('\n')

const REPORT = [
  '| FR | AC | Проверка | Доказательство | Статус |',
  '|---|---|---|---|---|',
  '| FR-001 | AC-001 | тест | node test: OK | PASS |',
].join('\n')

const SETTINGS_CONFIG = (verbosity) => ({
  batching: 'slice',
  slicesPerRun: 0,
  maxSubagentsPerRun: 2,
  regressionSlice: false,
  orchestrator: { reasoningEffort: 'high' },
  verbosity,
  evidence: 'required',
  review: 'advisory',
  reviewMinSlices: 5,
  opinions: 'off',
  roles: 'auto',
  projectMaxLines: 60,
  projectMaxBytes: 6144,
})

/**
 * Набор тестов инвариантов и документации.
 * @param {{ test: (label: string, fn: () => unknown) => Promise<void> }} ctx
 */
export async function run({ test }) {
  await test('FR-007: запись verbosity общая, без полей и имён других плагинов', () => {
    const entry = SETTINGS_SPEC.find((item) => item.key === 'verbosity')
    assert.ok(entry !== undefined, 'в SETTINGS_SPEC нет verbosity')
    assert.deepEqual(entry.rule, ['full', 'brief', 'minimal'])
    assert.equal(entry.group, 'run')
    assert.deepEqual(Object.keys(entry).sort(), ['group', 'hint', 'key', 'purpose', 'rule', 'title', 'valueHints'])
    assert.doesNotMatch(JSON.stringify(entry), /plugin|consumer|special.?field/iu)
  })

  await test('FR-007: проверки артефактов и отчёта не зависят от режима ответа', () => {
    for (const verbosity of ['full', 'brief', 'minimal']) {
      assert.deepEqual(checkSpec(SPEC, { verbosity }), checkSpec(SPEC))
      assert.deepEqual(checkTasks(TASKS, SPEC, { verbosity }), checkTasks(TASKS, SPEC))
      assert.deepEqual(checkReport(REPORT, { verbosity }), checkReport(REPORT))
    }
    assert.equal(checkSpec(SPEC).ok, true)
    assert.equal(checkTasks(TASKS, SPEC).ok, true)
    assert.equal(checkReport(REPORT).ok, true)
  })

  await test('FR-007: гейты, состояние и прямой вывод статуса не знают о verbosity', async () => {
    for (const file of [
      'lib/checks.js',
      'lib/approval.js',
      'lib/state.js',
      'lib/spec-state.js',
      'lib/commands/status.js',
      'lib/status-ui.js',
      'lib/router.js',
    ]) {
      const text = await read(file)
      assert.doesNotMatch(text, /verbosity/iu, `${file}: verbosity не должна менять проверки, гейты, состояние или статус`)
    }
  })

  await test('FR-007: таблица настроек не сокращается при minimal', () => {
    const full = settingsTable(SETTINGS_CONFIG('full'))
    const minimal = settingsTable(SETTINGS_CONFIG('minimal'))
    const count = (table) => table.split('\n').length
    assert.equal(count(full), count(minimal))
    assert.match(minimal, /\| verbosity \| minimal \|/)
    for (const key of [
      'batching',
      'slicesPerRun',
      'maxSubagentsPerRun',
      'regressionSlice',
      'orchestrator.reasoningEffort',
      'evidence',
      'review',
      'reviewMinSlices',
      'opinions',
      'roles',
      'projectMaxLines',
      'projectMaxBytes',
    ]) {
      assert.ok(minimal.includes(`| ${key} |`), `в таблице настроек нет ${key}`)
    }
  })

  await test('FR-007: внутренние промпты этапов и repair не сокращены', async () => {
    const build = await read('prompts/build.md')
    assert.match(build, /\| FR \| AC \| Проверка \| Доказательство \| Статус \|/)
    assert.match(build, /verification-report\.md/)
    const verify = await read('prompts/verify.md')
    assert.match(verify, /verification-report\.md/)
    const repair = await read('prompts/repair.md')
    assert.match(repair, /Код не пиши/)
  })

  await test('FR-008: нет зависимостей других плагинов', async () => {
    const pkg = JSON.parse(await read('package.json'))
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, 'появились dependencies')
  })

  await test('FR-008: README и docs описывают verbosity, режимы, области и ограничение проверки', async () => {
    const readme = await read('README.md')
    const design = await read('docs/design.md')
    for (const text of [readme, design]) {
      assert.match(text, /verbosity/u)
      assert.match(text, /`full`/u)
      assert.match(text, /`brief`/u)
      assert.match(text, /`minimal`/u)
    }
    assert.match(readme, /\| `verbosity` \| `full` \|/u)
    assert.match(readme, /не перехватывает финальный ответ модели в рантайме/u)
    assert.match(readme, /не подменяет его принудительно/u)
    assert.match(design, /не\s+перехватывает ответ в рантайме/u)
    assert.match(design, /принудительной\s+замены ответа нет/u)
    assert.match(design, /спека → `\.dspec\/config\.json` → умолчание/u)
  })
}
