/**
 * Контракт ответа этапа: проверяемая схема, а не только просьба в промпте.
 *
 * DSH не даёт плагину перехватить готовый ответ модели, поэтому проверка
 * используется тестами и может быть вызвана вручную/хуком позже. Она ловит
 * ровно то, что ломается чаще всего: нет `## Итог`, нет таблицы проверки,
 * нет своего блока этапа, нет цитаты или итоговой строки, потерян `Прогресс:`.
 *
 * Режим `verbosity` (`full`|`brief`|`minimal`) задаёт, какой формат допустим:
 * `full` — прежний полный контракт, `brief` — короткий итог и необязательные
 * короткие блоки проблем, `minimal` — только итоговая строка (и краткие строки
 * с причиной/ссылкой после блокировки). Вызов без режима проверяет `full`.
 */

/** Блок результата своего этапа. */
export const STAGE_BLOCK = {
  plan: '## План',
  build: '## Изменения',
  verify: '## Вердикт',
  fix: '## Правка',
  opinion: '## Мнение',
}

/** Режимы ответа настройки `verbosity`. */
export const VERBOSITIES = ['full', 'brief', 'minimal']

/** Блоки, допустимые в `brief` кроме `## Итог`. */
const BRIEF_SECTIONS = new Set(['Итог', 'Пробелы', 'Риски', 'Ответ на запрос'])

/** Маркеры проблем, которые нельзя молча спрятать. */
const PROBLEM_RE = /\b(?:FAIL|NOT TESTED)\b|\[NEEDS CLARIFICATION/iu

/** Ссылка на артефакт или вопрос, обязательная после блокировки в `minimal`. */
const REFERENCE_RE = /\[NEEDS CLARIFICATION|(?:functional-spec|technical-considerations|tasks|verification-report|request)\.md|\/dspec\b/iu

/** Экранировать строку для использования в RegExp. */
function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Строки ответа. */
function linesOf(text) {
  return String(text ?? '').split(/\r?\n/u)
}

/** Строки раздела `## <header>` до следующего заголовка; null — раздела нет. */
function sectionLines(lines, header) {
  const re = new RegExp(`^##\\s+${escapeRe(header)}\\s*$`, 'u')
  const start = lines.findIndex((line) => re.test(line))
  if (start === -1) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^##\s+\S/u.test(line))
  return end === -1 ? rest : rest.slice(0, end)
}

/** Все заголовки `## …` ответа. */
function headingsOf(lines) {
  return lines.flatMap((line) => {
    const match = /^##\s+(.+?)\s*$/u.exec(line)
    return match === null ? [] : [match[1]]
  })
}

/**
 * Итоговая строка в конце переданного текста: `✓ <stage>: done` или
 * `■ <stage>: blocked — <причина>`. Причина блокировки обязана быть непустой.
 * Возвращает `{ present, blocked, reason, ok }`.
 */
function finishAtEnd(text, stage) {
  const doneRe = new RegExp(`(?:^|\\n)✓ ${escapeRe(stage)}: done\\s*$`, 'u')
  if (doneRe.test(text)) return { present: true, blocked: false, reason: '', ok: true }
  const blockedRe = new RegExp(`(?:^|\\n)■ ${escapeRe(stage)}: blocked(?: — (.*))?\\s*$`, 'u')
  const match = blockedRe.exec(text)
  if (match === null) return { present: false, blocked: false, reason: '', ok: false }
  const reason = String(match[1] ?? '').trim()
  return { present: true, blocked: true, reason, ok: reason !== '' }
}

/** Итоговая строка как отдельная строка (для `minimal` после неё идут проблемы). */
function parseFinishLine(line, stage) {
  const text = String(line ?? '').trim()
  if (text === `✓ ${stage}: done`) return { present: true, blocked: false, reason: '', ok: true }
  const prefix = `■ ${stage}: blocked`
  if (!text.startsWith(prefix)) return { present: false, blocked: false, reason: '', ok: false }
  const rest = text.slice(prefix.length)
  const match = /^ — (.*)$/u.exec(rest)
  const reason = match === null ? '' : match[1].trim()
  return { present: true, blocked: true, reason, ok: reason !== '' }
}

/** Проверка режима `full`: прежний полный контракт без изменений. */
function checkFull(body, stage, progress, problems) {
  const need = (pattern, label) => { if (!pattern.test(body)) problems.push(label) }
  const block = STAGE_BLOCK[stage]
  if (block === undefined) problems.push(`неизвестный этап ${stage}`)

  need(/^## Итог\s*$/mu, 'нет блока ## Итог')
  need(/^\|\s*Что проверено\s*\|\s*Чем\s*\|\s*Факт\s*\|/mu, 'нет таблицы | Что проверено | Чем | Факт |')
  if (block !== undefined) {
    need(new RegExp(`^${block.replace('## ', '##\\s+')}\\s*$`, 'mu'), `нет блока ${block}`)
  }

  // Цитата этапа — последняя строка `> ◆ …`; итоговая строка — после неё.
  const quoteAt = body.lastIndexOf('\n> ◆ ')
  if (quoteAt === -1) problems.push('нет цитаты этапа (> ◆ …)')
  else {
    const finish = finishAtEnd(body.slice(quoteAt), stage)
    if (!finish.present) problems.push(`после цитаты нет строки ✓ ${stage}: done или ■ ${stage}: blocked`)
    else if (finish.blocked && finish.reason === '') problems.push('в блокировке нет причины')
  }

  if (progress !== '') {
    const lines = linesOf(body)
    const summary = (sectionLines(lines, 'Итог') ?? []).join('\n')
    if (!summary.includes(progress)) problems.push(`в ## Итог нет строки «${progress}»`)
  }
}

/** Проверка режима `brief`: короткий итог, проблемы не теряются. */
function checkBrief(body, stage, progress, problems) {
  const lines = linesOf(body)
  if (STAGE_BLOCK[stage] === undefined) problems.push(`неизвестный этап ${stage}`)

  if (!/^## Итог\s*$/mu.test(body)) problems.push('нет блока ## Итог')
  for (const heading of headingsOf(lines)) {
    if (!BRIEF_SECTIONS.has(heading)) problems.push(`в brief лишний блок ## ${heading}`)
  }

  const summary = sectionLines(lines, 'Итог') ?? []
  if (!summary.some((line) => line.trim() !== '')) problems.push('в brief пустой блок ## Итог')
  if (progress !== '' && !summary.join('\n').includes(progress)) problems.push(`в ## Итог нет строки «${progress}»`)

  for (const name of ['Пробелы', 'Риски', 'Ответ на запрос']) {
    const content = sectionLines(lines, name)
    if (content !== null && !content.some((line) => line.trim() !== '')) problems.push(`в brief пустой блок ## ${name}`)
  }

  if (/^\|\s*Что проверено\s*\|\s*Чем\s*\|\s*Факт\s*\|/mu.test(body)) {
    problems.push('в brief не должна дублироваться полная таблица проверки')
  }
  if (/(?:^|\n)>\s*◆/u.test(body)) problems.push('в brief не должна дублироваться цитата этапа')

  // Цитата в brief запрещена; итоговая строка — в конце ответа.
  const finish = finishAtEnd(body, stage)
  if (!finish.present) {
    problems.push(`нет итоговой строки ✓ ${stage}: done или ■ ${stage}: blocked — причина`)
  } else if (finish.blocked && finish.reason === '') {
    problems.push('в блокировке brief нет причины')
  } else if (!finish.blocked && PROBLEM_RE.test(body)) {
    problems.push('в brief проблемы FAIL/NOT TESTED/NEEDS CLARIFICATION не отражены как блокировка')
  }
}

/** Проверка режима `minimal`: только итоговая строка, после блокировки — причина и ссылка. */
function checkMinimal(body, stage, problems) {
  const lines = linesOf(body)
  if (STAGE_BLOCK[stage] === undefined) problems.push(`неизвестный этап ${stage}`)

  const nonEmpty = lines.filter((line) => line.trim() !== '')
  if (nonEmpty.length === 0) {
    problems.push(`нет итоговой строки ✓ ${stage}: done или ■ ${stage}: blocked — причина`)
    return
  }
  const finish = parseFinishLine(nonEmpty[0], stage)
  if (!finish.present) {
    problems.push(`первая непустая строка minimal должна быть итоговой строкой ✓ ${stage}: done или ■ ${stage}: blocked — причина`)
    return
  }
  const rest = nonEmpty.slice(1)
  if (finish.blocked) {
    if (finish.reason === '') problems.push('в блокировке minimal нет причины')
    if (rest.length === 0) {
      problems.push('в minimal после блокировки нет краткой причины со ссылкой на артефакт или вопрос')
    } else if (!REFERENCE_RE.test(rest.join('\n'))) {
      problems.push('в minimal после блокировки нет ссылки на артефакт или вопрос')
    }
  } else if (rest.length > 0) {
    problems.push(`в minimal при ✓ ${stage}: done есть лишний текст`)
  } else if (PROBLEM_RE.test(body)) {
    problems.push('в minimal проблемы FAIL/NOT TESTED/NEEDS CLARIFICATION не отражены как блокировка')
  }
}

/**
 * Проверить ответ модели по схеме этапа и выбранному режиму `verbosity`.
 *
 * @param {string} text — ответ модели целиком.
 * @param {{ stage?: string, progress?: string, verbosity?: 'full'|'brief'|'minimal' }} [options]
 *   stage: plan/build/verify/fix/opinion; progress: ожидаемая строка `Прогресс: …`
 *   (если плагин её выдал); verbosity: режим ответа, по умолчанию `full`.
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkResponse(text, { stage = 'plan', progress = '', verbosity = 'full' } = {}) {
  const body = String(text ?? '')
  const problems = []

  if (!VERBOSITIES.includes(verbosity)) {
    return {
      ok: false,
      problems: [`неизвестный режим ответа: ${verbosity}. Допустимые: ${VERBOSITIES.join(', ')}`],
    }
  }

  if (verbosity === 'full') checkFull(body, stage, progress, problems)
  else if (verbosity === 'brief') checkBrief(body, stage, progress, problems)
  else checkMinimal(body, stage, problems)

  if (/\{\{[A-Z][A-Z_0-9]*\}\}/u.test(body)) problems.push('в ответе остались заготовки {{…}}')

  return { ok: problems.length === 0, problems }
}
