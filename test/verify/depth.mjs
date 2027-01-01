/** S5: адаптивная глубина спеки auto|quick|full. */

import assert from 'node:assert/strict'

import { chooseDepth, depthTargets, DEPTHS } from '../../lib/depth.js'
import { DEFAULTS } from '../../lib/config-schema.js'
import { readEffectiveSettings } from '../../lib/settings-scope.js'
import { parseSettingsArg, SETTINGS_KEYS } from '../../lib/settings.js'

export async function run({ test }) {
  await test('S5: глубина — короткая постановка даёт quick, риск и объём дают full', () => {
    assert.deepEqual([...DEPTHS], ['auto', 'quick', 'full'])
    assert.equal(chooseDepth({ configured: 'auto', requestText: 'Добавить команду list и вывод расходов' }).depth, 'quick')
    // Риск относится к ревью, а не к размеру спеки: короткая задача остаётся quick.
    assert.equal(chooseDepth({ configured: 'auto', requestText: 'Добавить миграцию схемы хранения расходов' }).depth, 'quick')
    assert.equal(chooseDepth({ configured: 'auto', requestText: 'Пересчитать денежные суммы с округлением' }).depth, 'quick')
    assert.equal(chooseDepth({ configured: 'auto', requestText: 'Длинный текст '.repeat(200) }).depth, 'full')
    assert.equal(chooseDepth({ configured: 'auto', requestText: '' }).depth, 'full')
    assert.equal(chooseDepth({ configured: 'quick', requestText: 'миграция схемы' }).depth, 'quick')
    assert.equal(chooseDepth({ configured: 'full', requestText: 'коротко' }).depth, 'full')
    const quick = chooseDepth({ configured: 'auto', requestText: 'Добавить команду list' })
    assert.match(quick.reason, /короткая постановка/)
    assert.match(depthTargets('quick'), /3–5 AC/)
    assert.match(depthTargets('full'), /полный объём/)
  })

  await test('S5: depth — настройка с умолчанием auto и допустимыми значениями', () => {
    assert.equal(DEFAULTS.depth, 'auto')
    assert.deepEqual(SETTINGS_KEYS.depth, ['auto', 'quick', 'full'])
    assert.equal(parseSettingsArg('depth=quick').error, undefined)
    assert.ok(parseSettingsArg('depth=быстро').error)
    const row = readEffectiveSettings({ defaults: DEFAULTS }).find((item) => item.key === 'depth')
    assert.equal(row.value, 'auto')
  })
}
