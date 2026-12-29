/**
 * PROJECT.md: единоличное владение dspec, границы технической карты,
 * диагностика, read-only поведение и сохранение одобрения объёма.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, utimesSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { makeTestDir } from '../tmp.mjs'
import { fileURLToPath } from 'node:url'

import { apply } from '../../lib/index.js'
import { approvalIsStale, artifactsHash } from '../../lib/approval.js'
import { deriveStage, readSpecState } from '../../lib/state.js'
import { checkProjectText, projectFile, projectFileRel, projectState, missingProjectPaths } from '../../lib/project.js'
import { createStatusService } from '../../lib/status-service.js'
import { GOOD_SPEC } from './checks.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLEAN_TASKS = '- [ ] **Slice 1: работа и тест [FR-001,FR-002,FR-003]**\n  - [ ] T-001 — тест [Agent: reviewer]\n'
const VALID_PROJECT = [
  '# Проект',
  '',
  '- **Стек:** JavaScript, Node.js >=22 — `package.json`',
  '- **Проверка:** `npm test` — `package.json`',
  '- **Структура:** `lib/`, `test/`',
  '- **Конвенции:** ESM, не определено',
  '- **Не делать:** не трогать `node_modules`',
].join('\n')

/** Текст доставленного сообщения: строка или объект сообщения ядра. */
function promptText(message) {
  if (typeof message === 'string') return message
  const content = Array.isArray(message?.content) ? message.content : []
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

/** Заглушка DSH для apply: обработчик команды `dspec` и журнал доставки. */
function hostFor(workspace, config = {}) {
  let handler
  const delivered = []
  apply({
    get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined),
    effect: () => () => {},
    on: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
    commands: { register: (definition) => { handler = definition.handler } },
  }, config)
  const agent = {
    session: { header: { id: 'sess', cwd: workspace } },
    followup: async (message) => { delivered.push(message); return true },
  }
  return { run: (rawInput) => handler({ rawInput, agent }), delivered }
}

/** Дайджест файлов и mtime workspace: read-only вызов не должен его менять. */
async function treeDigest(root) {
  const hash = createHash('sha256')
  const walk = async (dir) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).split(path.sep).join('/')
      const info = await stat(full)
      hash.update(`${rel}:${entry.isDirectory() ? 'd' : 'f'}:${info.mtimeMs}:`)
      if (entry.isDirectory()) await walk(full)
      else hash.update(await readFile(full))
    }
  }
  await walk(root)
  return hash.digest('hex')
}

/** Workspace с одной спекой 001-demo и активной сессией sess. */
async function workspaceWithSpec(prefix) {
  const dir = await makeTestDir(prefix)
  const specDir = path.join(dir, 'context', 'spec', '001-demo')
  await mkdir(specDir, { recursive: true })
  await mkdir(path.join(dir, '.dspec', 'sessions'), { recursive: true })
  await writeFile(path.join(specDir, 'functional-spec.md'), GOOD_SPEC, 'utf8')
  await writeFile(path.join(dir, '.dspec', 'sessions', 'sess.json'), JSON.stringify({ spec: '001-demo' }), 'utf8')
  return { dir, specDir }
}

/**
 * Набор тестов: владение, границы, диагностика, read-only и одобрение объёма.
 * @param {{ test: (label: string, fn: () => unknown) => Promise<void> }} ctx
 */
export async function run({ test }) {
  await test('PROJECT.md: plan создаёт карту только при отсутствии и не правит существующую', async () => {
    const { dir, specDir } = await workspaceWithSpec('dspec-project-plan-')
    try {
      const host = hostFor(dir, { projectMap: false })
      const without = await host.run('plan')
      assert.equal(without.kind, 'success', without.text)
      assert.equal(host.delivered.length, 1, 'промпт plan не отправлен')
      const created = promptText(host.delivered[0])
      assert.match(created, /создай `PROJECT\.md`/)
      assert.match(created, /технические факты/)
      assert.match(created, /без продуктовых требований/)
      assert.equal(existsSync(projectFile(dir)), false, 'команда сама создала карту без модели')

      await writeFile(projectFile(dir), VALID_PROJECT, 'utf8')
      const before = await treeDigest(dir)
      const second = hostFor(dir, { projectMap: false })
      const withFile = await second.run('plan')
      assert.equal(withFile.kind, 'success', withFile.text)
      const message = promptText(second.delivered[0])
      assert.doesNotMatch(message, /создай `PROJECT\.md`/)
      assert.match(message, /не редактируй/)
      assert.match(message, /\/dspec project refresh/)
      assert.equal(await readFile(path.join(specDir, 'functional-spec.md'), 'utf8'), GOOD_SPEC)
      assert.equal(await readFile(projectFile(dir), 'utf8'), VALID_PROJECT)
      assert.equal(await treeDigest(dir), before, 'plan изменил файлы workspace')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('/dspec project refresh: отправляет пересборку карты и сам ничего не пишет', async () => {
    const dir = await makeTestDir('dspec-project-refresh-')
    try {
      await writeFile(projectFile(dir), VALID_PROJECT, 'utf8')
      const before = await treeDigest(dir)
      const host = hostFor(dir)
      const out = await host.run('project refresh')
      assert.equal(out.kind, 'success', out.text)
      assert.equal(host.delivered.length, 1, 'промпт refresh не отправлен')
      const prompt = promptText(host.delivered[0])
      assert.match(prompt, /Пересобери `PROJECT\.md`/)
      assert.match(prompt, /dspec — единственный автор и владелец технической карты/)
      assert.match(prompt, /фактические конфиги/)
      assert.match(prompt, /пять разделов/)
      assert.match(prompt, /продуктовые требования/)
      assert.match(prompt, /другие инструменты и плагины/)
      assert.equal(await readFile(projectFile(dir), 'utf8'), VALID_PROJECT, 'refresh переписал карту без модели')
      assert.equal(await treeDigest(dir), before, 'refresh изменил файлы workspace')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('status и read-only вызовы ничего не пишут', async () => {
    const { dir, specDir } = await workspaceWithSpec('dspec-project-readonly-')
    try {
      await writeFile(projectFile(dir), VALID_PROJECT, 'utf8')
      await writeFile(path.join(specDir, 'state.json'), JSON.stringify({ stage: 'ready' }), 'utf8')
      const before = await treeDigest(dir)
      const host = hostFor(dir)
      const status = await host.run('')
      assert.equal(status.kind, 'success', status.text)
      assert.match(status.text, /Активная: 001-demo/)
      const project = await host.run('project')
      assert.equal(project.kind, 'success', project.text)
      assert.match(project.text, /PROJECT\.md/)
      const service = createStatusService({})
      await service.list(dir)
      await service.get(dir, '001-demo')
      assert.equal(await treeDigest(dir), before, 'read-only вызов изменил файлы workspace')
      assert.equal(await readFile(path.join(specDir, 'state.json'), 'utf8'), '{"stage":"ready"}')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('PROJECT.md: продуктовые поля и нестабильные данные диагностируются в /dspec project и plan', async () => {
    const { dir } = await workspaceWithSpec('dspec-project-product-')
    try {
      const bad = [
        '# Проект',
        '- **Стек:** Node.js >=22',
        '- **Проверка:** `npm test`',
        '- **Структура:** roadmap, приоритеты, FR-001, 2.0.0, 2026-12-28',
        '- **Конвенции:** ESM',
        '- **Не делать:** —',
      ].join('\n')
      await writeFile(projectFile(dir), bad, 'utf8')
      const problems = checkProjectText(bad)
      assert.ok(problems.some((problem) => /продуктовые требования/.test(problem)))
      assert.ok(problems.some((problem) => /маркеры требований/.test(problem)))
      assert.ok(problems.some((problem) => /версия пакета/.test(problem)))
      assert.ok(problems.some((problem) => /дата/.test(problem)))
      const host = hostFor(dir)
      const show = await host.run('project')
      assert.equal(show.kind, 'success', show.text)
      assert.match(show.text, /Замечания:/)
      assert.match(show.text, /\/dspec project refresh/)
      const plan = await host.run('plan')
      assert.equal(plan.kind, 'success', plan.text)
      const prompt = promptText(host.delivered.at(-1))
      assert.match(prompt, /PROJECT\.md не соответствует правилам/)
      assert.match(prompt, /\/dspec project refresh/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('PROJECT.md: отсутствие, устаревание, лимиты и манифест дают диагностику и refresh', async () => {
    const dir = await makeTestDir('dspec-project-diag-')
    try {
      await mkdir(path.join(dir, 'lib'), { recursive: true })
      await mkdir(path.join(dir, 'test'), { recursive: true })
      await writeFile(path.join(dir, 'package.json'), '{"name":"x"}', 'utf8')
      const host = hostFor(dir)
      const missing = await host.run('project')
      assert.equal(missing.kind, 'success', missing.text)
      assert.match(missing.text, /PROJECT\.md отсутствует/)
      assert.match(missing.text, /\/dspec project refresh/)

      await writeFile(projectFile(dir), VALID_PROJECT, 'utf8')
      const over = await host.run('project')
      assert.match(over.text, /Проверено путей/)
      await mkdir(path.join(dir, '.dspec'), { recursive: true })
      await writeFile(path.join(dir, '.dspec', 'config.json'), JSON.stringify({ projectMaxLines: 2, projectMaxBytes: 2 }), 'utf8')
      const limited = await host.run('project')
      assert.match(limited.text, /сверх бюджета/)
      assert.match(limited.text, /\/dspec project refresh/)
      await rm(path.join(dir, '.dspec', 'config.json'), { force: true })

      const old = new Date(Date.now() - 40 * 86_400_000)
      utimesSync(projectFile(dir), old, old)
      assert.equal(projectState(dir, 'context/spec', {}).level, 'stale')
      const stale = await host.run('project')
      assert.match(stale.text, /не обновлялся/)
      assert.match(stale.text, /\/dspec project refresh/)

      const now = new Date()
      utimesSync(projectFile(dir), now, now)
      await writeFile(path.join(dir, 'package.json'), '{"name":"x"}', 'utf8')
      const future = new Date(Date.now() + 5 * 60_000)
      utimesSync(path.join(dir, 'package.json'), future, future)
      assert.equal(projectState(dir, 'context/spec', {}).level, 'behind')
      const behind = await host.run('project')
      assert.match(behind.text, /Манифест стека новее PROJECT\.md/)
      assert.match(behind.text, /\/dspec project refresh/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('PROJECT.md: ручное изменение карты не сбрасывает approvalHash и stage', async () => {
    const { dir, specDir } = await workspaceWithSpec('dspec-project-approval-')
    try {
      await writeFile(path.join(specDir, 'technical-considerations.md'), '# Tech\n', 'utf8')
      await writeFile(path.join(specDir, 'tasks.md'), CLEAN_TASKS, 'utf8')
      await writeFile(projectFile(dir), VALID_PROJECT, 'utf8')
      const hash = await artifactsHash(specDir)
      const state = { stage: 'working', approvedAt: '2026-12-05T09:00:00.000Z', approvalHash: hash }
      const stateFile = path.join(specDir, 'state.json')
      await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      const stateBefore = await readFile(stateFile, 'utf8')

      const changed = VALID_PROJECT.replace('ESM, не определено', 'ESM, Node.js >=22')
      await writeFile(projectFile(dir), changed, 'utf8')
      assert.equal(await artifactsHash(specDir), hash, 'PROJECT.md попал в отпечаток одобрения')
      assert.equal(await approvalIsStale(specDir, state), false, 'одобрение объёма устарело из-за карты')
      assert.equal(deriveStage(specDir, state), 'working', 'стадия сбросилась из-за карты')
      assert.equal(await readFile(stateFile, 'utf8'), stateBefore, 'state.json изменился из-за карты')
      assert.equal((await readSpecState(specDir)).stage, 'working')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  await test('PROJECT.md: промпты, шаблон и карта dspec не содержат продуктовых и сторонних полей', async () => {
    const kernel = await readFile(path.join(ROOT, 'prompts', '_kernel.md'), 'utf8')
    const plan = await readFile(path.join(ROOT, 'prompts', 'plan.md'), 'utf8')
    const project = await readFile(path.join(ROOT, 'prompts', 'project.md'), 'utf8')
    const template = await readFile(path.join(ROOT, 'templates', 'project.md'), 'utf8')
    const map = await readFile(path.join(ROOT, 'PROJECT.md'), 'utf8')
    assert.match(kernel, /техническая карта/)
    assert.match(kernel, /автор и владелец — dspec/)
    assert.match(kernel, /обновляет только `\/dspec project refresh`/)
    assert.match(plan, /не редактируй/)
    assert.match(plan, /\/dspec project refresh/)
    assert.match(project, /dspec — единственный автор и владелец технической карты/)
    assert.match(project, /фактические конфиги/)
    assert.match(project, /продуктовые требования/)
    assert.match(project, /другие инструменты и плагины/)
    const templateLines = template.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    assert.equal(templateLines[0], '# Проект')
    assert.equal(templateLines.length, 6, 'шаблон: только заголовок и пять разделов')
    for (const section of ['Стек', 'Проверка', 'Структура', 'Конвенции', 'Не делать']) {
      assert.ok(templateLines.some((line) => line.startsWith(`- **${section}:**`)), `шаблон: нет раздела ${section}`)
    }
    assert.deepEqual(checkProjectText(map), [], 'карта dspec не проходит проверку')
    assert.deepEqual(missingProjectPaths(map, ROOT).missing, [], 'в карте dspec битые пути')
    assert.doesNotMatch(map, /плагин|plugin|FR-\d|AC-\d|roadmap|приоритет|очеред|продуктов/iu)
    assert.equal(projectFileRel(ROOT, {}), 'PROJECT.md')
  })
}
