/**
 * Этап plan: дисциплина уточнений.
 *
 * Агент сам закрывает фактические и технические вопросы, задаёт пользователю
 * только продуктовые неопределённости и не маскирует догадки. Открытый
 * `[NEEDS CLARIFICATION: …]` держит `draft`; после ответа артефакт обновляется,
 * ответ фиксируется, маркер снимается.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkSpec, checkTasks, openQuestions } from '../../lib/checks.js'
import { planGaps } from '../../lib/plan.js'
import { deriveStage, specFiles } from '../../lib/state.js'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const read = (file) => readFile(path.join(ROOT, file), 'utf8')

const CLEAN_SPEC = [
  '# Functional Specification: Демо',
  '',
  '## 2. Functional Requirements (The "What")',
  '',
  '### FR-001 — Лимит',
  '',
  '**Требование:** Пользователь видит лимит.',
  '',
  '**Acceptance criteria:**',
  '- [ ] AC-001 — When открыт список, then показан лимит 100 строк.',
  '',
  '## Change Log',
  '',
  '- Спека создана.',
].join('\n')

const CLEAN_TECH = [
  '# Technical Specification: Демо',
  '',
  '## 2. Proposed Solution',
  '',
  'FR-001: структура файлов — `lib/export.js`; внутренняя библиотека форматирования',
  'выбрана встроенная, потому что проект без внешних зависимостей.',
  '',
  '## 5. Testing Strategy',
  '',
  'FR-001: способ тестирования — `node --test`, потому что проверки уже такие.',
].join('\n')

const CLEAN_TASKS = [
  '- [ ] **Slice 1: лимит и тест [FR-001]**',
  '  - [ ] T-001 — Реализовать лимит [Agent: coder]',
  '  - [ ] T-002 — Тест лимита [Agent: reviewer]',
  '',
].join('\n')

async function workspaceWithPlan(prefix, { spec = CLEAN_SPEC, tech = CLEAN_TECH, tasks = CLEAN_TASKS } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  const specDir = path.join(dir, 'context', 'spec', '001-demo')
  await mkdir(specDir, { recursive: true })
  await writeFile(path.join(specDir, 'functional-spec.md'), spec)
  await writeFile(path.join(specDir, 'technical-considerations.md'), tech)
  await writeFile(path.join(specDir, 'tasks.md'), tasks)
  return { dir, specDir }
}

function sectionOf(text, heading) {
  const start = text.indexOf(heading)
  assert.ok(start >= 0, `нет раздела ${heading}`)
  const rest = text.slice(start + heading.length)
  const next = rest.search(/\n#{1,3} /u)
  return next === -1 ? rest : rest.slice(0, next)
}

/**
 * Набор тестов: источники фактов, технические и продуктовые вопросы,
 * блокировка ready и след ответа в артефакте.
 * @param {{ test: (label: string, fn: () => unknown) => Promise<void> }} ctx
 */
export async function run({ test }) {
  await test('plan: факт из request/карты/кода не задаётся вопросом', async () => {
    const plan = await read('prompts/plan.md')
    for (const source of [
      '`request.md`',
      'задаче/трекере',
      '`PROJECT.md`',
      'документации',
      'конфигах',
      'коде',
      'уже принятых артефактах активной спеки',
    ]) {
      assert.ok(plan.includes(source), `plan.md: не назван источник «${source}»`)
    }
    assert.match(plan, /Есть — используй и не переспрашивай/u)
  })

  await test('plan: техническая неопределённость решается агентом и не блокирует план', async () => {
    const plan = await read('prompts/plan.md')
    for (const item of ['структура файлов', 'внутренняя библиотека', 'формат внутренних данных', 'способ тестирования']) {
      assert.ok(plan.includes(item), `plan.md: не назван технический пример «${item}»`)
    }
    assert.match(plan, /реши сам, запиши выбор и основание в `technical-considerations\.md`/u)
    const { dir, specDir } = await workspaceWithPlan('dspec-clarify-tech-')
    try {
      const specText = await readFile(path.join(specDir, 'functional-spec.md'), 'utf8')
      const techText = await readFile(path.join(specDir, 'technical-considerations.md'), 'utf8')
      const tasksText = await readFile(path.join(specDir, 'tasks.md'), 'utf8')
      assert.equal(openQuestions(specText).length, 0)
      assert.match(techText, /выбрана встроенная, потому что/u, 'выбор и основание не записаны')
      assert.deepEqual(checkSpec(specText), { ok: true, problems: [] })
      assert.deepEqual(checkTasks(tasksText, specText), { ok: true, problems: [] })
      assert.equal(await deriveStage(specDir, {}), 'ready', 'технический выбор заблокировал план')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('plan: продуктовая неопределённость задаётся или оставляет блокирующий маркер', async () => {
    const plan = await read('prompts/plan.md')
    for (const item of ['поведение пользователя', 'объём', 'приоритет', 'лимиты', 'исключения', 'критерии приёмки']) {
      assert.ok(plan.includes(item), `plan.md: не назван продуктовый пример «${item}»`)
    }
    assert.match(plan, /одним блоком через `ask_user_question`/u)
    assert.match(plan, /конкретными вариантами и последствиями/u)
    assert.match(plan, /\[NEEDS CLARIFICATION: точный вопрос\]/u)
    const marked = `${CLEAN_SPEC}\n- Какой лимит? [NEEDS CLARIFICATION: точный лимит?]\n`
    const checked = checkSpec(marked)
    assert.equal(checked.ok, false)
    assert.ok(checked.problems.some((problem) => /открытые вопросы/.test(problem)), checked.problems.join('; '))
  })

  await test('plan: ответ снимает блокировку и отражается в артефакте', async () => {
    const plan = await read('prompts/plan.md')
    assert.match(plan, /после ответа обнови артефакт, зафиксируй ответ \(FR\/AC и `## Change Log`\) и сними маркер/u)
    const openSpec = [
      '# Functional Specification: Демо',
      '',
      '### FR-001 — Лимит',
      '',
      '**Требование:** Пользователь видит лимит списка.',
      '',
      '**Acceptance criteria:**',
      '- [ ] AC-001 — When открыт список, then показан установленный лимит.',
      '',
      '## Change Log',
      '',
      '- Спека создана.',
      '- [NEEDS CLARIFICATION: какой лимит строк показывать?]',
    ].join('\n')
    const { dir, specDir } = await workspaceWithPlan('dspec-clarify-answer-', {
      spec: openSpec,
    })
    try {
      assert.equal(await deriveStage(specDir, {}), 'draft', 'маркер не держит draft')
      const answered = openSpec
        .replace('then показан установленный лимит.', 'then показан лимит 100 строк.')
        .replace('- [NEEDS CLARIFICATION: какой лимит строк показывать?]', '- Ответ пользователя: лимит 100 строк; обновлены FR-001 и AC-001.')
      await writeFile(path.join(specDir, 'functional-spec.md'), answered)
      assert.equal(openQuestions(answered).length, 0, 'маркер остался после ответа')
      assert.match(answered, /FR-001 и AC-001/u, 'ответ не отражён в артефакте')
      assert.deepEqual(checkSpec(answered), { ok: true, problems: [] })
      assert.equal(await deriveStage(specDir, {}), 'ready', 'после ответа спека не стала ready')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('plan: открытый блокирующий [NEEDS CLARIFICATION] не даёт ready', async () => {
    const { dir, specDir } = await workspaceWithPlan('dspec-clarify-block-', {
      spec: `${CLEAN_SPEC}\n- Нужно ли исключение? [NEEDS CLARIFICATION: какие исключения?]\n`,
    })
    try {
      const files = specFiles(specDir, {})
      assert.equal(files.hasOpenQuestions, true)
      assert.equal(files.specOk, false)
      assert.equal(await deriveStage(specDir, {}), 'draft', 'план с маркером стал ready')
      // Открытый вопрос — не механический дефект для автопочинки: снять его
      // можно только ответом, обновлением артефакта и удалением маркера.
      assert.deepEqual(planGaps(files), { missing: [], problems: [] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('plan: скрытые продуктовые допущения запрещены', async () => {
    const plan = await read('prompts/plan.md')
    const request = await read('prompts/request.md')
    assert.match(plan, /Не маскируй догадку словом «предполагается»/u)
    assert.match(plan, /не принимай продуктовое решение за пользователя/u)
    assert.match(plan, /остальное не додумывай/u)
    assert.doesNotMatch(plan, /в допущениях|допущения/iu, 'plan.md: допущение вместо вопроса')
    assert.doesNotMatch(request, /допущения/iu, 'request.md: допущение вместо вопроса')
  })

  await test('plan: правило уточнений не упоминает сторонние плагины и их поля', async () => {
    const plan = await read('prompts/plan.md')
    const request = await read('prompts/request.md')
    const design = sectionOf(await read('docs/design.md'), '### 4.14 Уточнения на этапе plan')
    const readme = sectionOf(await read('README.md'), '### Уточнения на этапе plan')
    const forbidden = /dsh-spec-loop|dawos|awos|VK\s*ID|plugin|плагин/iu
    for (const [name, text] of [
      ['prompts/plan.md', plan],
      ['prompts/request.md', request],
      ['docs/design.md', design],
      ['README.md', readme],
    ]) {
      assert.doesNotMatch(text, forbidden, `${name}: сторонний плагин или его поле`)
    }
  })
}
