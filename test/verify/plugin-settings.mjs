/**
 * Настройки плагина в нативной панели DSH: Config-схема, умолчания,
 * volatile-поля, валидация, нормализация конфига и модель страницы.
 */
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { makeTestDir } from '../tmp.mjs'

import { apply, Config, DEFAULTS } from '../../lib/index.js'
import { normalizePluginConfig } from '../../lib/config-schema.js'
import { SETTINGS_SPEC } from '../../lib/settings.js'
import { loadPanel } from './panel-stub.mjs'

const KEYS = SETTINGS_SPEC.map((entry) => entry.key)

/** Значение поля из конфига: effort лежит вложенным в orchestrator. */
function settingOf(config, key) {
  if (key === 'orchestrator.reasoningEffort') return config?.orchestrator?.reasoningEffort
  return config?.[key]
}

/** Значение по умолчанию из DEFAULTS. */
function defaultOf(key) {
  return key === 'orchestrator.reasoningEffort' ? DEFAULTS.orchestrator.reasoningEffort : DEFAULTS[key]
}

/** Минимальный хост для apply(): команды и контекст без DSH-рантайма. */
function hostOf(workspace) {
  const host = {}
  const ctx = {
    get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined),
    effect: () => () => {},
    on: () => {},
    inject: (deps, callback) => callback({ webServer: { register: (value) => { host.route = value; return () => {} } }, effect: (fn) => fn() }),
    provide: () => {},
    systemPrompt: { section: () => {} },
    commands: { register: (definition) => { host.command = definition } },
  }
  return { host, ctx }
}

/**
 * Набор тестов: схема настроек плагина и страница DSH.
 * @param {{ test: (label: string, fn: () => unknown) => Promise<void> }} ctx
 */
export async function run({ test }) {
  await test('Config: все 13 настроек volatile и по умолчанию равны DEFAULTS', () => {
    const result = Config['~standard'].validate({})
    assert.equal(result.issues, undefined, 'пустой конфиг должен приниматься')
    for (const key of KEYS) {
      const cell = settingOf(result.value, key)
      assert.equal(typeof cell?.get, 'function', `${key}: нет volatile-ссылки`)
      assert.equal(cell.get(), defaultOf(key), `${key}: значение по умолчанию`)
    }
    assert.equal(DEFAULTS.opinions, 'off')
    assert.equal(DEFAULTS.roles, 'auto')
    const schema = Config.toJSON()
    assert.equal(schema.type, 'object')
    for (const entry of SETTINGS_SPEC) {
      const leaf = entry.key === 'orchestrator.reasoningEffort'
        ? schema.dict.orchestrator?.dict?.reasoningEffort
        : schema.dict[entry.key]
      assert.ok(leaf !== undefined, `${entry.key}: поля нет в toJSON()`)
      assert.equal(leaf.meta.volatile, true, `${entry.key}: meta.volatile`)
      assert.equal(leaf.meta.default, defaultOf(entry.key), `${entry.key}: meta.default`)
      assert.equal(typeof leaf.meta.description, 'string')
    }
    assert.doesNotThrow(() => JSON.stringify(schema), 'toJSON() должен быть сериализуем')
  })

  await test('Config: служебные ключи сохраняются, значения нормализуются, apply видит их', async () => {
    const input = {
      specsDir: 'specs',
      projectFile: 'MAP.md',
      stateFile: 'state.json',
      configFile: 'config.json',
      review: 'blocking',
      slicesPerRun: 2,
      regressionSlice: true,
      batching: 'all',
      verbosity: 'brief',
      roles: 'Analyst, QA',
      projectMap: false,
      custom: 'keep',
      orchestrator: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    }
    const parsed = Config['~standard'].validate(input)
    assert.equal(parsed.issues, undefined, JSON.stringify(parsed.issues))
    assert.equal(parsed.value.specsDir, 'specs')
    assert.equal(parsed.value.projectMap, false)
    assert.equal(parsed.value.custom, 'keep')
    assert.equal(parsed.value.review.get(), 'blocking')
    assert.equal(parsed.value.slicesPerRun.get(), 2)
    assert.equal(parsed.value.regressionSlice.get(), true)
    assert.equal(parsed.value.batching.get(), 'all')
    assert.equal(parsed.value.roles.get(), 'analyst,qa')
    assert.equal(parsed.value.orchestrator.provider, 'p')
    assert.equal(parsed.value.orchestrator.model, 'm')
    assert.equal(parsed.value.orchestrator.reasoningEffort.get(), 'low')

    const normalized = normalizePluginConfig(parsed.value)
    assert.equal(normalized.review, 'blocking')
    assert.equal(normalized.slicesPerRun, 2)
    assert.equal(normalized.regressionSlice, true)
    assert.equal(normalized.roles, 'analyst,qa')
    assert.deepEqual(normalized.orchestrator, { provider: 'p', model: 'm', reasoningEffort: 'low' })

    const plain = normalizePluginConfig({ review: 'off', orchestrator: { reasoningEffort: 'low' } })
    assert.equal(plain.review, 'off')
    assert.equal(plain.opinions, 'off')
    assert.equal(plain.roles, 'auto')
    assert.deepEqual(plain.orchestrator, {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
    })

    const workspace = await makeTestDir('dspec-plugin-config-')
    try {
      await mkdir(path.join(workspace, 'context', 'spec'), { recursive: true })
      const { host, ctx } = hostOf(workspace)
      const volatile = Config['~standard'].validate({ review: 'blocking', orchestrator: { reasoningEffort: 'low' } }).value
      apply(ctx, volatile)
      assert.equal(typeof host.command?.handler, 'function')
      const answer = await host.command.handler({
        rawInput: 'settings show',
        agent: { session: { header: { id: 'sess', cwd: workspace } } },
      })
      assert.equal(answer.kind, 'success', answer.text)
      assert.match(answer.text, /\| review \| blocking \|/)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  await test('Config: неверные значения отклоняются с путём поля, повторная проверка volatile работает', () => {
    const bad = Config['~standard'].validate({
      review: 'bad',
      slicesPerRun: -1,
      maxSubagentsPerRun: 1.5,
      regressionSlice: 'maybe',
      opinions: 'sometimes',
      roles: 'quux',
      projectMaxLines: 0,
      projectMaxBytes: 0,
      orchestrator: { reasoningEffort: 'max' },
    })
    assert.ok(Array.isArray(bad.issues), 'ожидались issues')
    const paths = bad.issues.map((issue) => issue.path.join('.'))
    for (const expected of [
      'review',
      'slicesPerRun',
      'maxSubagentsPerRun',
      'regressionSlice',
      'opinions',
      'roles',
      'projectMaxLines',
      'projectMaxBytes',
      'orchestrator.reasoningEffort',
    ]) {
      assert.ok(paths.includes(expected), `нет ошибки для ${expected}: ${paths.join(', ')}`)
    }
    for (const issue of bad.issues) assert.equal(typeof issue.message, 'string')
    const badOrchestrator = Config['~standard'].validate({ orchestrator: 'high' })
    assert.ok(badOrchestrator.issues.some((issue) => issue.path.join('.') === 'orchestrator'))

    const first = Config['~standard'].validate({ review: 'off', roles: 'qa' })
    assert.equal(first.issues, undefined)
    const second = Config['~standard'].validate(first.value)
    assert.equal(second.issues, undefined, JSON.stringify(second.issues))
    assert.equal(second.value.review.get(), 'off')
    assert.equal(second.value.roles.get(), 'qa')
  })

  await test('client: манифест страницы совпадает с SETTINGS_SPEC и умолчаниями', async () => {
    const { panel, clientSource, tRu, tEn } = await loadPanel()
    assert.equal(panel.PLUGIN_ROW_KEY, '@thedronzik/dsh-dspec#dspec')
    const fields = panel.PLUGIN_SETTINGS_GROUPS.flatMap((group) => group.fields)
    assert.deepEqual(Array.from(fields, (field) => field.key), KEYS)
    for (const entry of SETTINGS_SPEC) {
      const field = fields.find((item) => item.key === entry.key)
      assert.equal(field.default, defaultOf(entry.key), `${entry.key}: умолчание в манифесте`)
      const available = Array.isArray(field.values) ? field.values : (Array.isArray(field.options) ? field.options : [])
      for (const hintKey of Object.keys(entry.valueHints)) {
        assert.ok(available.includes(hintKey), `${entry.key}: в манифесте нет значения ${hintKey}`)
        for (const [locale, t] of [['ru', tRu], ['en', tEn]]) {
          const key = `ps.${entry.key}.value.${hintKey}`
          assert.ok(typeof t(key) === 'string' && t(key) !== key, `${locale}: нет ${key}`)
        }
      }
      for (const [locale, t] of [['ru', tRu], ['en', tEn]]) {
        const key = `ps.${entry.key}.purpose`
        assert.ok(typeof t(key) === 'string' && t(key) !== key, `${locale}: нет ${key}`)
      }
      if (entry.key === 'regressionSlice') {
        assert.equal(field.kind, 'switch')
      } else if (Array.isArray(entry.rule)) {
        assert.equal(field.kind, 'select')
        assert.deepEqual(Array.from(field.options), entry.rule, `${entry.key}: варианты`)
      } else if (entry.rule === 'list') {
        assert.equal(field.kind, 'text')
      } else {
        assert.equal(field.kind, 'number')
        assert.equal(field.min, entry.rule === 'int1' ? 1 : 0)
        assert.equal(field.step, 1)
      }
    }
    assert.match(clientSource, /ctx\.slots\.inject\('plugins\.row\.config'/)
    assert.match(clientSource, /name:\s*'plugins\.row\.config'/)
    assert.match(clientSource, /ctx\.slots\.inject\('plugins\.bundle\.config'/)
    assert.match(clientSource, /name:\s*'plugins\.bundle\.config'/)
    assert.match(clientSource, /key:\s*'@thedronzik\/dsh-dspec'/)
    assert.match(clientSource, /configForms\.get\('dspec'\)/)
    assert.match(clientSource, /form\.mutate\(ops,\s*snapshot\.revision\)/)
    assert.match(clientSource, /role:\s*'switch'/)
    assert.match(clientSource, /className: 'dspec-ps-desc'/)
    assert.match(clientSource, /className: 'dspec-ps-values'/)
    assert.match(clientSource, /className: 'dspec-ps-value'/)
    assert.doesNotMatch(clientSource, /['"]ps\.(default|changed|reset)['"]|dspec-ps-reset/)
    assert.match(clientSource, /const scope = item\.scope === 'spec' \? 'spec' : 'default'/)
    assert.doesNotMatch(clientSource, /run\(item\.commonLine/)
    assert.equal(panel.styles.infoCode.fontWeight, 700)
  })

  await test('client: модель показывает значения, описание и путь вложенного effort', async () => {
    const { panel, tRu, tEn } = await loadPanel()
    for (const key of KEYS) {
      assert.ok(typeof tRu(`ps.${key}.title`) === 'string' && tRu(`ps.${key}.title`) !== `ps.${key}.title`, `ru: нет ps.${key}.title`)
      assert.ok(typeof tEn(`ps.${key}.title`) === 'string' && tEn(`ps.${key}.title`) !== `ps.${key}.title`, `en: нет ps.${key}.title`)
    }
    const state = {
      status: 'ready',
      writable: true,
      revision: 7,
      value: {
        review: 'blocking',
        batching: 'all',
        regressionSlice: true,
        roles: 'analyst,qa',
        orchestrator: { reasoningEffort: 'low' },
      },
    }
    const model = panel.pluginSettingsModel(state, tRu)
    assert.equal(model.phase, 'ready')
    assert.equal(model.writable, true)
    assert.equal(model.revision, 7)
    assert.deepEqual(Array.from(model.groups, (group) => group.id), ['run', 'checks', 'discuss', 'project'])
    assert.deepEqual(Array.from(model.groups, (group) => group.label), ['Прогон', 'Проверки и приёмка', 'Обсуждение', 'PROJECT.md'])
    const byKey = Object.fromEntries(model.groups.flatMap((group) => group.fields).map((field) => [field.key, field]))
    assert.equal(byKey.review.value, 'blocking')
    assert.equal(byKey.review.purpose, tRu('ps.review.purpose'))
    assert.notEqual(byKey.review.purpose, '')
    assert.deepEqual(Array.from(byKey.review.values, (row) => row.value), ['off', 'advisory', 'blocking'])
    assert.equal(byKey.review.values.find((row) => row.value === 'advisory').text, tRu('ps.review.value.advisory'))
    assert.deepEqual(Array.from(byKey.review.path), ['review'])
    assert.deepEqual(Array.from(byKey.slicesPerRun.values, (row) => row.value), ['0', '1+'])
    const effort = byKey['orchestrator.reasoningEffort']
    assert.equal(effort.value, 'low')
    assert.equal(effort.purpose, tRu('ps.orchestrator.reasoningEffort.purpose'))
    assert.deepEqual(Array.from(effort.values, (row) => row.value), ['high', 'low', 'off'])
    assert.deepEqual(Array.from(effort.path), ['orchestrator', 'reasoningEffort'])
    assert.equal(byKey.batching.value, 'all')
    assert.equal(byKey.regressionSlice.value, true)
    assert.deepEqual(Array.from(byKey.regressionSlice.values, (row) => row.value), ['true', 'false'])
    assert.equal(byKey.roles.value, 'analyst,qa')

    const loading = panel.pluginSettingsModel({ status: 'unavailable' }, tRu)
    assert.equal(loading.phase, 'unavailable')
    assert.equal(loading.groups.flatMap((group) => group.fields).find((field) => field.key === 'review').value, 'advisory')
  })
}
