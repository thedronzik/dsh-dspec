# Контракт состояния спек `dspecStatus`

Публичный контракт плагина dspec для чтения состояния спек. Один и тот же
вычислитель снимка использует `/dspec status`, панель `/dspec/api` и
Host-сервис `dspecStatus`, поэтому данные не расходятся.

## Сервис

Плагин регистрирует Host-сервис `dspecStatus` в момент `apply`:

```js
const status = ctx.get('dspecStatus') // или ctx.dspecStatus
```

Сервис не хранит `ctx`, не знает о конкретных внешних плагинах и их полях и не
добавляет новых зависимостей пакета.

### Метаданные

- `contractVersion` — целое число `>= 1`, сейчас `3` (версия 3 добавила
  `autoAction`, подтверждение привязки и `size`; версия 2 —
  штатные гейты больше не вопросы/блокеры, добавлены `gates.g1`/`gates.g2`).
- `capabilities` — массив строк; обязательные значения:
  - `structured-blockers` — блокировки и предупреждения структурированы;
  - `structured-questions` — открытые вопросы к человеку структурированы;
  - `report-freshness` — свежесть отчёта выражена явно.
  - `structured-gates` — штатные гейты Γ1/Γ2 выражены полями `gates.g1` и
    `gates.g2`, а не элементами `openQuestions`/`blockers`.
  - `advisory-warning-actions` — warning может нести безопасное `autoAction`;
  - `continue-binding-confirmation` — результат `continue` содержит `binding`;
    точный указатель сессии остаётся источником истины;
  - `plan-size` — снимок публикует `size` (FR, AC, слайсы, задачи).

Те же `contractVersion` и `capabilities` есть у каждого снимка и у результата
`list`/`get`.

### Методы

- `list(workspace: string): Promise<StatusListResult>` — все спеки каталога
  `path.resolve(workspace, config.specsDir)`. Отсутствующий каталог даёт пустой
  список без диагностики; нет доступа/чтения — диагностика без исключения.
- `get(workspace: string, ref: string): Promise<StatusGetResult>` — снимок одной
  спеки. `ref` разрешается только среди перечисленных спек: точное совпадение
  по каталогу (`dir`, basename или путь относительно workspace), затем по `id`,
  затем по `slug`. Путь наружу не строится. Неизвестная или неоднозначная
  ссылка даёт `snapshot: null` и блокирующую диагностику `lookup-not-found` /
  `lookup-ambiguous`.

```text
StatusListResult {
  contractVersion: 3
  capabilities: string[]
  items: SpecStatusSnapshot[]   // числовой id, затем dir
  diagnostics: Issue[]
}

StatusGetResult {
  contractVersion: 3
  capabilities: string[]
  snapshot: SpecStatusSnapshot | null
  diagnostics: Issue[]
}
```

## Снимок спеки

```text
SpecStatusSnapshot {
  contractVersion: 3
  capabilities: ['structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates', 'advisory-warning-actions', 'continue-binding-confirmation', 'plan-size']
  id: string
  dir: string                 // путь каталога спеки относительно workspace, через '/'
  slug: string
  topic: string
  stage: 'draft' | 'ready' | 'working' | 'review' | 'done' | 'unknown'
  nextStep: 'spec' | 'gate1' | 'implement' | 'verify' | 'gate2' | 'done' | 'fix' | 'diagnose'
  nextCommand: string         // '/dspec ...'
  nextText: string
  gates: {
    gate1: 'approved' | 'pending' | 'unknown'
    gate1At: string           // YYYY-MM-DD или ''
    gate2: 'ready' | 'pending' | 'unknown'
    reportFresh: boolean
    reportStaleReason: 'missing' | 'stale' | 'unreadable' | null
    g1: {
      ready: boolean
      blockers: Issue[]       // причины, мешающие пройти Γ1
    }
    g2: {
      ready: boolean
      reportFresh: boolean
      allPass: boolean        // свежий отчёт, проверки ok, нет FAIL/NOT TESTED
      blockers: Issue[]       // причины, мешающие пройти Γ2
    }
  }
  accepted: boolean           // true только на стадии done
  report: {
    path: string | null
    exists: boolean
    fresh: boolean
    staleReason: 'missing' | 'stale' | 'unreadable' | null
    staleAt: string | null
    statuses: { fail: string[], notTested: string[] }
  }
  checks: {
    ok: boolean
    specOk: boolean
    tasksOk: boolean
    reportOk: boolean
    coverageOk: boolean
    text: string
  }
  progress: {
    slicesDone: number
    slicesTotal: number
    tasksDone: number
    tasksTotal: number
    currentTask: string
  }
  openQuestions: Question[]
  blockers: Issue[]
  warnings: Issue[]
  diagnostics: Issue[]
}
```

Обязательные поля присутствуют всегда; отсутствие значения — `null`, `false`
или пустой массив, но не `undefined`. Данные — обычный JSON без функций, классов
и циклических ссылок.

### Вопросы, причины, диагностика

```text
Question {
  id: string                  // стабильный детерминированный идентификатор
  text: string
  source: 'needs-clarification' | 'interactive' | 'gate'
  blocking: boolean
  state: 'open' | 'resolved'
  artifact: string | null     // путь относительно workspace
  line: number | null
}

Issue {
  code: string
  category: 'question' | 'check' | 'plan' | 'gate' | 'approval' | 'report'
          | 'state' | 'read' | 'legacy' | 'project' | 'lookup'
  severity: 'error' | 'warning' | 'info'
  blocking: boolean
  message: string
  questionId: string | null
  artifact: string | null
  line: number | null
  ac: string | null
}
```

- Маркер `[NEEDS CLARIFICATION: …]` в `functional-spec.md` даёт вопрос с
  `source: 'needs-clarification'`, `blocking: true`, `state: 'open'`, артефактом,
  строкой и блокирующей причиной `open-question` с `questionId`.
- Штатные гейты Γ1/Γ2 не являются вопросами и блокерами: `gate:gate1`,
  `gate:gate2` и `gate-pending` больше не выдаются (значения `gate` в
  `Question.source` и `gate-pending` в словаре кодов оставлены для
  совместимости со старыми записями). `openQuestions` содержит только
  настоящие вопросы (`needs-clarification` и сохранённые `interactive`);
  `interactive` зарезервирован для уже сохранённых записей, сервис не задаёт
  вопросов сам и не открывает диалогов.

### Структурированные гейты

- `gates.g1.ready`: `true` на `working`/`review`/`done` (гейт уже пройден) и на
  `ready`, когда нет реальных вопросов и блокеров категорий
  `question|plan|check|state`. На `draft`/`unknown` — `false`, `blockers: []`.
- `gates.g2.allPass = reportFresh && checks.reportOk && checks.coverageOk` и в
  свежем отчёте нет `FAIL`/`NOT TESTED`. `gates.g2.ready`: на `review` — только
  при `allPass` и отсутствии блокирующих причин; на `done` — `true`,
  `blockers: []`; на остальных стадиях — `false`, `blockers: []`.
- `gates.g2.blockers` на `review` содержит причины `report-missing`,
  `report-stale`, `report-unreadable`, `report-fail`, `report-not-tested`,
  `check-report`, `check-coverage`, `approval-stale`, `open-question` и др.
  `gates.g1.blockers` на `ready` — блокеры плана/проверок/вопросов.

### Стадии, гейты, следующее

- Пять стадий `draft → ready → working → review → done` и стадия `unknown`;
  правила стадии и гейтов — общие `stageFromFiles`/`gatesFor`.
- `unknown` выставляется, когда `state.json` не читается или не JSON-объект,
  стадия вне пяти и вне таблицы legacy, нет пригодных `id`/`slug`, `acceptedAt`
  есть при стадии не `done`, явная стадия или гейт противоречит признакам.
  Для `unknown` гейты равны `unknown`, а `nextStep` — `diagnose`, `nextCommand` —
  `/dspec`.
- `report.fresh` и `gates.reportFresh` — свежесть по `reportIsFresh` и отчёту:
  `missing` — файла нет, `stale` — старше `reportStaleAt`, `unreadable` — ошибка
  чтения/stat. На `review` отсутствующий, помеченный устаревшим или нечитаемый
  отчёт даёт `fresh: false`, `gate2: 'pending'` и блокирующий `report-missing`,
  `report-stale` или `report-unreadable`.
- Свежий отчёт с `FAIL` или `NOT TESTED` (кроме `done`) даёт отдельные блокеры
  `report-fail` и `report-not-tested` с `ac`, `category: 'report'`,
  `severity: 'error'`, `blocking: true`; `gate2` становится `pending`.
- На `review` с открытыми AC следующий шаг — `fix` и `/dspec <замечание>`.
- Устаревшее одобрение на `working`/`review` — блокирующий `approval-stale`.
  На `done` одобрение не блокирует и не требует нового `build`: остаточные
  замечания (`approval-stale`, `report-*`, `check-*`) переносятся в `warnings`
  с `blocking: false`, а `accepted` равен `true`. Одобрение зависит от
  `functional-spec.md`, `technical-considerations.md`, объёма `tasks.md` и
  проверочного контракта `execution-plan.json`; отметки прогресса задач,
  `verification-report.md` и журналы проверок в отпечаток не входят.

### Коды причин

Блокировки (`blockers`, `blocking: true`):
`open-question`, `gate-pending` (зарезервирован, не выдаётся), `gate-unavailable` (зарезервирован), `plan-missing`,
`check-spec`, `check-tasks`, `check-report`, `check-coverage`, `report-missing`,
`report-stale`, `report-unreadable`, `report-fail`, `report-not-tested`,
`approval-stale`, `state-unknown`, `state-invalid`, `state-contradictory`,
`lookup-not-found`, `lookup-ambiguous`, `project-missing`.

Предупреждения (`warnings`, `blocking: false`):
`project-missing`, `project-over`, `project-stale`, `project-behind`,
`project-unreadable`, `legacy-done-mismatch`, `legacy-accepted-by-artifact`.
На `done` в `warnings` также переносятся остаточные коды блокеров
(`approval-stale`, `report-*`, `check-*`) — та же форма `Issue` с
`blocking: false` и `severity: 'warning'`.

Диагностика (`diagnostics`):
`foreign-entry`, `state-invalid`, `state-unknown`, `state-contradictory`,
`read-error`. Блокирующие диагностические проблемы чтения дублируются в
`blockers` затронутого снимка. Ошибка одного элемента не прерывает перечисление:
остальные спеки возвращаются, а проблемы — диагностиками.

## Версионирование и совместимость

- `contractVersion` — целое `>= 1`. Ломающее изменение увеличивает версию;
  аддитивное добавление полей сохраняет версию и объявляется через `capabilities`
  и этот документ.
- Новая версия контракта не знает о конкретных внешних плагинах и потребителях.
- `/dspec status` и `/dspec/api` сохраняют прежний текст/payload и набор ключей;
  обычные команды dspec по-прежнему меняют артефакты и состояние. Глобального
  read-only режима нет — read-only относится только к вызовам `dspecStatus`.

## Read-only и конкурентность

- `list` и `get` только читают файлы workspace (`readFile`, `readdir`, `stat`,
  `existsSync`) и считают ответ в памяти. Они не создают, не изменяют, не
  переименовывают и не удаляют файлы и каталоги, включая `state.json`,
  `.dspec`, указатели активной спеки, конфигурацию и журнал сессии.
- Сервис не запускает команды dspec, модель, субагентов, пишущие проверки,
  диалоги или вопросы человеку и не меняет права/настройки. Legacy-состояние
  сливается в памяти, без записи миграции.
- Справочных общих изменяемых кешей и дискового кеша нет: каждый вызов читает
  актуальные файлы и считает снимок заново. Последовательные и параллельные
  (`Promise.all`) вызовы независимы; переименованный каталог находится по
  новому `dir`, `id` или `slug` без кеша.
- Исключения fs/JSON не выходят наружу: они становятся `diagnostics`.
