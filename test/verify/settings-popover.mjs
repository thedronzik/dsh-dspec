/**
 * Попап принадлежит чипу активной спеки и содержит только её состояние.
 *
 * Проверяем: нет страниц выбора/создания спеки, нет New/Switch/Session в
 * действиях, вторичная страница не переживает закрытие, а без активной спеки
 * чип не рисуется вовсе.
 */

import assert from 'node:assert/strict'

import { loadPanel } from './panel-stub.mjs'

const { clientSource, panel, tRu, tEn } = await loadPanel()
const source = clientSource.replace(/\r\n/g, '\n')

function slice(start, end) {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `нет участка «${start}»`)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, `нет конца «${end}» после «${start}»`)
  return source.slice(from, to)
}

const PAYLOAD = {
  spec: '025-demo',
  topic: 'Страницы попапа',
  stage: 'working',
  sessionName: 'сессия 025',
  settings: [],
}

export async function run({ test }) {
  await test('попап: только действия текущей спеки и настройки', () => {
    const model = panel.popoverModel(panel.normalizePayload(PAYLOAD), tRu)
    assert.deepEqual([...model.pages.names], ['actions', 'settings'])
    assert.deepEqual({ ...model.pages.titles }, { settings: tRu('label.settings') })
    assert.equal(model.picker, undefined)
    assert.deepEqual(Array.from(model.actions, (action) => action.key), ['build', 'status'])
    assert.equal(model.actions.some((action) => ['session', 'switch', 'newSpec'].includes(action.key)), false)
    assert.equal(source.includes("id: 'dspec-new-spec'"), false, 'в попапе осталась форма новой спеки')
    assert.equal(source.includes('/dspec switch ${spec.id}'), false, 'в попапе остался выбор спеки')
    assert.equal(source.includes('styles.pickerRow'), false, 'в попапе остался список спек')
    assert.equal(source.includes('page === \'picker\''), false)
    assert.equal(source.includes('page === \'input\''), false)
    assert.equal(source.includes('function subcommandOptions'), false, 'клиент снова перехватывает голый /dspec')
  })

  await test('настройки: шестерёнка, «назад» и Escape остаются одной вторичной страницей', () => {
    const pop = slice('function Popover(', 'function SpecBar(')
    const bar = slice('function SpecBar(', 'return {\n      inject:')
    assert.match(pop, /page === 'settings'\n(\s*)\? h\(SettingsPage, \{ model: model\.settings, t, run \}\)/)
    assert.match(pop, /h\(SettingsPage, \{ model: model\.settings, t, run \}\)/)
    assert.match(bar, /const \[page, setPage\] = React\.useState\('actions'\)/)
    assert.match(pop, /onClick: \(\) => setPage\(page === 'settings' \? 'actions' : 'settings'\)/)
    assert.match(pop, /onClick: \(\) => setPage\('actions'\)/)
    // Закрытие крестиком/из чипа, клик снаружи и Escape возвращают основную.
    assert.match(bar, /const close = \(\) => \{\n(\s*)setOpen\(false\)\n(\s*)setPage\('actions'\)/)
    assert.match(bar, /if \(!insideRoot && !insidePopover\) \{\n(\s*)setOpen\(false\)\n(\s*)setPage\('actions'\)/)
    assert.match(bar, /setOpen\(false\)\n(\s*)setPage\('actions'\)\n(\s*)headRef\.current\?\.focus\(\)/)
    // Повторное открытие чипа сбрасывает страницу.
    assert.match(bar, /if \(open\) \{\n(\s*)close\(\)\n(\s*)return\n(\s*)\}\n(\s*)setPage\('actions'\)/)
    assert.equal(tRu('settings.back'), 'Назад')
    assert.equal(tEn('settings.back'), 'Back')
    const model = panel.popoverModel(panel.normalizePayload(PAYLOAD), tRu)
    assert.equal(model.pages.titles.actions, undefined)
    assert.equal(panel.styles.pageHead.display, 'flex')
  })

  await test('чип: без активной спеки не рисуется, сбой не создаёт пустой чип', () => {
    const bar = slice('function SpecBar(', 'return {\n      inject:')
    assert.match(bar, /if \(!model\.hasSpec\) return null/)
    assert.match(bar, /React\.useEffect\(\(\) => \{\n(\s*)if \(!model\.hasSpec\) \{\n(\s*)setOpen\(false\)\n(\s*)setPage\('actions'\)/)
    // Заглушки «dspec» без номера больше нет.
    assert.equal(bar.includes("model.header.id === '' ? 'dspec'"), false)
    assert.equal(bar.includes("if (!open) measure()"), false)
    const empty = panel.popoverModel(panel.normalizePayload({}), tRu)
    assert.equal(empty.hasSpec, false)
    assert.equal(empty.actions.length, 0)
    assert.equal(empty.header.id, '')
  })

  await test('done: движения нет, есть итог, отчёт и «Завершить» с подтверждением', () => {
    const done = panel.popoverModel(panel.normalizePayload({
      spec: '025-demo', stage: 'done', report: 'context/spec/025-demo/verification-report.md',
    }), tRu)
    assert.deepEqual(Array.from(done.actions, (action) => action.key), ['status', 'report', 'finish'])
    assert.equal(done.actions.some((action) => action.primary), false)
    const finish = done.actions.find((action) => action.key === 'finish')
    assert.equal(finish.kind, 'finish')
    assert.equal(finish.label, tRu('action.finish'))
    assert.match(source, /window\.confirm\(t\('confirm\.finish'\)\)/)
    assert.match(source, /run\('\/dspec detach'\)/)
    assert.equal(panel.dictionaries.ru['confirm.finish'].includes('чип исчезнет'), true)
  })

  await test('словари: ru и en совпадают, подписи завершения и новой жизни на месте', () => {
    const ruKeys = Object.keys(panel.dictionaries.ru).sort()
    const enKeys = Object.keys(panel.dictionaries.en).sort()
    assert.deepEqual(ruKeys, enKeys)
    for (const key of ['action.finish', 'tip.finish', 'confirm.finish', 'action.settings', 'label.settings']) {
      assert.ok(ruKeys.includes(key), `нет ключа ${key}`)
    }
    assert.equal(tRu('action.finish'), 'Завершить')
    assert.equal(tEn('action.finish'), 'Finish')
  })
}
