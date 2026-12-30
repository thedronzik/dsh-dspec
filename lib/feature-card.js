/**
 * Карточка фичи для этапа: компактная выжимка вместо полного плана и прошлых
 * артефактов. Содержит тему, стадию, глубину, FR/AC и слайсы; полные
 * артефакты модель читает по ссылкам только при необходимости.
 */

const CARD_LIMIT = 1600

function uniqueLines(text, re, limit) {
  const found = []
  for (const match of String(text ?? '').matchAll(re)) {
    const line = match[0].replace(/\s+/gu, ' ').trim()
    if (line !== '' && !found.includes(line)) found.push(line)
    if (found.length >= limit) break
  }
  return found
}

/**
 * @param {{ specRel: string, stage?: string, topic?: string, depth?: string, specText?: string, tasksText?: string }} input
 * @returns {string}
 */
export function buildFeatureCard({
  specRel = '',
  stage = '',
  topic = '',
  depth = '',
  specText = '',
  tasksText = '',
} = {}) {
  const fr = uniqueLines(specText, /^#{1,4}\s+FR-\d+[^\n]*/gmu, 8)
  const ac = uniqueLines(specText, /^[ \t]*[-*][ \t]*\[[ xX-]\][ \t]+AC-\d+[^\n]*/gmu, 10)
  const slices = uniqueLines(tasksText, /^[ \t]*[-*][ \t]*\[[ xX-]\][ \t]+\*\*Slice[^\n]*/gmu, 8)
  const lines = [
    `Карточка фичи: ${specRel}${topic === '' ? '' : ` — ${topic}`}`,
    `Стадия: ${stage || 'не задана'}${depth === '' ? '' : ` · глубина: ${depth}`}`,
    fr.length > 0 ? `FR: ${fr.join('; ')}` : 'FR: см. functional-spec.md',
    ac.length > 0 ? `AC: ${ac.join('; ')}` : 'AC: см. functional-spec.md',
    slices.length > 0 ? `Слайсы: ${slices.join('; ')}` : 'Слайсы: см. tasks.md',
    'Полные файлы читай только по ссылкам и без повторного чтения неизменённого.',
  ]
  const text = lines.join('\n')
  return text.length <= CARD_LIMIT ? text : `${text.slice(0, CARD_LIMIT - 1)}…`
}
