# @dr-co/dshcli

CLI для управления живым хостом DeepSeek Harness (DSH) через unix-сокет.

Состоит из двух частей:

- **плагин** `@dr-co/dshcli` (этот пакет) — живёт внутри процесса DSH, открывает unix-сокет и обслуживает запросы: сессии, инструменты агента, хуки жизненного цикла;
- **утилита** `cli/dshcli` — тонкий клиент на Node (>=22, один пакет, зависимость `yaml`), ходит в этот сокет; ставится тем же `npm install`/`dsh plugin add` (bin `dshcli`).

## Установка

```sh
# из npm (публичный пакет, bin dshcli установится вместе с плагином)
dsh plugin --profile web add @dr-co/dshcli
npm i -g @dr-co/dshcli                # если нужен только CLI

# из исходников
cd /home/dsh/work/ai/src/dshcli
npm pack                                              # -> dr-co-dshcli-<version>.tgz
dsh plugin --profile web add file:./dr-co-dshcli-<version>.tgz
# (пакет попадает в dsh.profile.bundles профиля web)
```

После установки перезапустить хост (`dsh_restart` / рестарт юнита `dsh-server`).

Утилита ставится вместе с пакетом: `bin.dshcli` → `./cli/dshcli`, зависимость `yaml` из npm.
Глобально: `npm i -g @dr-co/dshcli` (или `file:./dr-co-dshcli-<version>.tgz`); в профиле DSH —
`dsh plugin --profile web add ...` создаёт `node_modules/.bin/dshcli`. Python для CLI не нужен.
Сейчас на хосте `/usr/local/bin/dshcli` — симлинк на `cli/dshcli` из исходников.

Вывод `-o yaml` для многострочных строк использует литеральные блоки (`|` / `|-`), а не кавычки
с `\n` — библиотека `yaml` сама выбирает блок, когда он валиден (хвостовые пробелы/табы/CR
откатываются в кавычки).

Сокет по умолчанию — `~/.dshcli.sock`; переопределяется полем `socketPath` в конфиге плагина или переменной `DSHCLI_SOCKET` (плагин и CLI читают её одинаково). У CLI ещё есть `--socket PATH`.

## CLI

```
dshcli [глобальные опции] <команда> [аргументы]
```

Глобальные опции (можно ставить до или после команды):

| Опция | Значение |
| --- | --- |
| `-o, --output FMT` | `text` (по умолчанию), `json`, `yaml` |
| `-i, --input FMT` | формат структурированного ввода: `json` или `yaml` (stdin или позиционный payload) |
| `--socket PATH` | путь к сокету |
| `--timeout SEC` | ожидание ответа, по умолчанию 120, `0` — бесконечно |
| `-h, --help` | справка (с именем команды — справка по ней) |
| `-V, --version` | версия CLI |

Код возврата: `0` — успех, любой ненулевой — ошибка (ошибка RPC, сеть, кривой ввод, а также результат инструмента с `isError: true`). `Ctrl+C` — 130.

Язык справки и сообщений — от локали: `LC_ALL`/`LC_MESSAGES`/`LANG` с `ru*` включают русский,
остальное — английский; явно задаётся `DSHCLI_LANG=ru|en` (важнее локали).

`<session>` — полный id (`session-...`), уникальный префикс id или уникальная подстрока заголовка.

Текст, который не задан аргументами, читается со stdin (например, `echo 'привет' | dshcli session message <session>`). С `-i json|yaml` stdin (или payload-аргумент) разбирается как mapping; конкретные поля — в `dshcli help <команда>`.

### Сессии

```sh
dshcli ls                             # state id title [cwd]: state = run/ok/cold
dshcli ls -o yaml                     # все поля строки: projections (title, tokenUsage,
                                      # modelSelection, agentPreset, lastPromptAt...), cwd и т.д.
dshcli session show <session> -o json # одна сессия целиком
dshcli session new "Заголовок" --cwd /home/dsh/work      # печатает id
dshcli session new "Заголовок" --preset assistant --workspace <id>
echo '{"title":"Из YAML","cwd":"/tmp","agentPreset":"assistant"}' \
  | dshcli session new -i yaml
dshcli session rename <session> "Новый заголовок"
dshcli session message <session> "текст"          # сообщение пользователя, mode queue
dshcli session message <session> --mode steer "перебить текущий ход"
dshcli session steer <session> "..."              # = message --mode steer
dshcli session note <session> "записка"           # записка (не user-сообщение, но будит сессию)
dshcli session note <session> --no-wake "..."      # контекстная заметка без пробуждения
dshcli session cancel <session>
dshcli session search "запрос"
dshcli cat <session>                  # весь лог сессии: сообщения, тулзы, результаты, заголовки
dshcli cat <session> --reasoning      # плюс reasoning-блоки модели
dshcli cat <session> --all            # плюс служебные события (turn/step/job/...)
dshcli cat <session> --attachments DIR # выкачать картинки/файлы из истории в DIR
dshcli cat <session> -o json          # {sessionId, title, records, attachments?}
```

`cat` ходит по истории назад страницами (`session.page`, по 200 сообщений) и разворачивает
её в хронологический порядок — работает и для живой, и для холодной сессии. Текстовый вывод:
`== user ==` / `== assistant ==` / `-- tool call <имя> --` (аргументы) / `-- tool result --`,
ссылки на вложения как `[image: имя тип WxH NNNB id=...]` / `[file: ...]`. С `--attachments DIR`
вложения скачиваются через `session.attachment` (картинки — `readImage`, файлы — `readFileStream`)
и сохраняются под оригинальным именем (или id), картинкам добавляется расширение по mediaType; в тексте появляется
путь. Если вложение не удалось получить/записать — в stderr ошибка, код возврата 1.
В `-o json|yaml` поле `records` — сырые события сессии, `attachments` (если запрошены) —
`{attachmentId: {kind, mediaType?, name?, bytes?, width?, height?, path?|error?}}`.

`session new` (RPC `session.create`): `title`, `cwd`, `agentPreset`/`preset`, `workspaceId`/`workspace`
(`cwd` и `workspaceId` взаимоисключающие, алиасы принимают и CLI, и плагин), `sessionId` для
переиспользования пустой сессии. Заголовок применяется сразу через `session.rename`.
Создание через CLI шлёт cordis-событие `dshcli/session-bind` (`{sessionId, transport: "cli"}`):
dsh-assistants запоминает транспорт `cli` и подбирает пару по правилам `transport=cli`.

`session message` (RPC `session.message`, алиас `session.prompt`): `sessionId`, `text` (или
`content`), `mode: queue|steer`. Поля structured input: `sessionId`, `text`, `mode`.
Возвращает `{sessionId, mode, accepted, messageId, turn, queued}`: `turn` — номер хода, к которому
сообщение относится (или будет относиться в очереди); плагин ищет сообщение в inbox агента, а если
его уже забрали — в логе (`user/message` с тем же `rpcId`). Текст: `ok <id> turn <N> message <id>`.

`session note` (RPC `session.note`): записка, а не сообщение пользователя — это `user/message`
с `source = {kind: "dshcli", form: "notice", summary: <первая строка>}`. По умолчанию записка
будит сессию и открывает ход (`agent.followup`, как напоминание планировщика): возвращает
`{sessionId, messageId, wake: true, accepted: true, turn, queued, persisted, status}`, где
`queued` — был ли агент занят в момент приёма (записка ждёт следующего хода), а `status` —
состояние агента до `followup` (`idle`/`running`); текст `ok <id> note <messageId> turn <N>`.
С `--no-wake` (`wake: false`) записка кладётся как контекст через `agent.inject()` и не будит
простаивающего агента: работающий заберёт её на ближайшей границе шага, простаивающий оставит
до следующего message/note; возвращает
`{sessionId, messageId, wake: false, pending: true, delivered: "next-step", status}`.

### Промпт

```sh
dshcli prompt                          # глобальная сборка (без агента/сессии)
dshcli prompt <session>                # промпт для агента сессии (холодная поднимется)
dshcli prompt <session> --sections     # текстом, с заголовком на каждую секцию
dshcli prompt <session> -o yaml        # секции с именами: кто дал какую часть
```

Плагин добавляет свою секцию `dshcli` (order 5200) — рассказывает модели, что на хосте есть
утилита `dshcli`: через неё скрипты/сервисы/cron могут разбудить сессию запиской или сообщением,
вызвать инструмент (`tools call`), прочитать историю; в промпт сессии подставляется её id.
Секции в `-o json|yaml`: `sections: [{name, order, text, complete?}]` — `name` и есть источник
(`dshcli`, `dsh-nodes`, `tool:bash`, `dsh-assistants:personas`, ...), `contexts: [{name, text}]` —
рантайм-контекст (working-directory, sandbox, ...), `tools: [имена]`, `prompt` — склеенный текст.
Глобальная сборка без сессии: часть переменных (например `{{model}}`) не подставляется —
это шаблон.

### Инструменты агента

```sh
dshcli tools list                          # глобальный реестр инструментов
dshcli tools list --session <session>      # что видит агент этой сессии
dshcli tools show read                     # полное описание + JSON Schema параметров
dshcli tools show read --session <session>
echo '{"file_path":"/etc/hostname"}' | dshcli tools call read
echo 'path: /etc/hostname' | dshcli tools call read -i yaml --session <session>
dshcli tools call bash '{"command":"date"}' --session <session>
dshcli tools call read -o json < args.json
```

- `tools list` (RPC `tool.list`): `schemas()` реестра — для сессии берётся scope её агента,
  холодная сессия при этом поднимается (`resolveAgent`).
- `tools show` (RPC `tool.describe`): `name`, полное `description`, `parameters`,
  плюс `timeoutMs` и `outputSchema`, если инструмент их объявляет.
- `tools call` (RPC `tool.call`): вызывает инструмент напрямую, вне хода модели,
  через `ctx.tools.execute()`. `--session` привязывает вызов к агенту сессии
  (рабочий каталог, scope, права). В лог сессии (`tool/call`, `tool/result`) такой вызов
  не пишется — только в хуки (`tool.result`). Ошибка инструмента печатается и даёт код 1.

### Хуки и хост

```sh
dshcli watch                                # все события
dshcli watch session.created session.title  # выбранные
dshcli watch -o json                        # по кадру JSON на строку
dshcli ping
dshcli rpc methods
dshcli rpc session.list '{}'
dshcli help session new                     # справка по конкретной команде
```

## Автодополнение (bash и zsh)

```sh
dshcli completion bash                 # напечатать скрипт для bash
dshcli completion zsh                  # напечатать скрипт для zsh

# bash
eval "$(dshcli completion bash)"       # в ~/.bashrc
dshcli completion bash | sudo tee /usr/share/bash-completion/completions/dshcli

# zsh (после compinit)
eval "$(dshcli completion zsh)"        # в ~/.zshrc
dshcli completion zsh | sudo tee /usr/local/share/zsh/site-functions/_dshcli
```

Скрипты вызывают скрытую команду `dshcli __complete -- <слова...>` (и `--with-desc` для zsh).
Она подсказывает: команды и подкоманды, флаги (включая контекстные: `--cwd`, `--no-wake`,
`--session`, `--attachments`, ...), значения `-o`/`-i`/`--mode`, id сессий (живой запрос
`session.list`, в zsh с заголовками в описании; принимает префикс id и голый префикс без
`session-`), имена инструментов для `tools show|call` (с учётом `--session`), события для
`watch`. Если хост недоступен — тихо без ошибок.

## Протокол сокета: JSON-RPC 2.0 / MCP

Сокет говорит на **MCP (Model Context Protocol)** поверх newline-delimited JSON-RPC 2.0:
запрос — одна строка `{"jsonrpc":"2.0","id":..,"method":..,"params":..}`, ответ — одна строка
с `result` или `error`; нотификации — строки без `id`. Одно соединение может держать
несколько запросов подряд. CLI — тонкая надстройка над этим протоколом.

Стандартные методы MCP:
- `initialize` → `{protocolVersion, capabilities: {tools, resources: {subscribe: true}, prompts}, serverInfo: {name: "dshcli", version}}`; затем нотификация `notifications/initialized`;
- `ping` → `{}`;
- `tools/list` → `{tools: [{name, description, inputSchema}]}` — инструменты `session_list`, `session_show`, `session_create`, `session_rename`, `session_message`, `session_note`, `session_cancel`, `session_search`, `session_page`, `session_attachment`, `prompt_get`, `tool_list`, `tool_describe`, `tool_call`;
- `tools/call` `{name, arguments}` → `{content: [{type: "text", text: JSON}], structuredContent: <результат>, isError}` — ошибки исполнения инструмента приходят как `isError: true` (в `structuredContent: {code, message}`);
- `resources/list` — по ресурсу на сессию: `dshcli://session/<sessionId>`;
- `resources/templates/list` — шаблоны `dshcli://session/{sessionId}`, `.../{sessionId}/history` (сырые события), `.../{sessionId}/prompt` (текст промпта);
- `resources/read` `{uri}` → `{contents: [{uri, mimeType, text}]}`; `resources/subscribe`/`unsubscribe` `{uri}` → нотификации `notifications/resources/updated {uri}` при событиях сессии;
- `prompts/list` → `{prompts: []}`.

Vendor-методы (наши расширения, вне MCP):
- `dshcli/status` → `{name, version, pid, socket, protocol: "mcp", tools, events}`;
- `dshcli/watch` `{events?: [...]}` → `{subscribed}`; дальше по соединению идут нотификации
  `notifications/dshcli/event {event, data}` — это хук-события (`session.created`, `session.title`,
  `session.message`, `tool.result`, ...).

Старые имена методов (`session.list`, `session.message`, `session.prompt`, `prompt.get`,
`tool.call`, ...) сохранены как алиасы (тот же JSON-RPC, результат — сырой объект инструмента).

Ошибки JSON-RPC: `-32601` unknown method, `-32602` invalid params (наш `bad-request`),
`-32603` internal, `-32000` доменная ошибка с `data: {code, message}` (`session-not-found`,
`ambiguous-session`, `tool-not-found`, `resolve-failed`, `attachment-unavailable`, а также
`RemoteError` DSH: `session/not-found`, `gateway/bad-request`, `workspace/not-found`, ...).
CLI печатает `dshcli: <code>: <message>`.

### MCP для внешних клиентов: `dshcli mcp`

```sh
dshcli mcp            # stdio MCP-сервер, проксирующий строки JSON-RPC в сокет
```

Мост ничего не переводит: stdin → сокет, сокет → stdout. Любой MCP-клиент (DSH как MCP-клиент,
Claude Desktop и т.п.) может запустить `dshcli mcp` и получить те же инструменты/ресурсы.
Пример конфигурации MCP-сервера: команда `dshcli`, аргументы `["mcp"]` (сокет — из
`DSHCLI_SOCKET` или `~/.dshcli.sock`).

## Инструмент модели `dshcli`

Плагин регистрирует в `ctx.tools` один модель-фейсинг инструмент **`dshcli`** — тот же набор
команд, что у CLI, но нативно (без shell и без дочернего процесса):

```json
{"command": "ls"}
{"command": "note", "text": "проверь почту", "wake": false}
{"command": "message", "session": "4af9b299", "text": "продолжай"}
{"command": "cat", "reasoning": true}
{"command": "tools_call", "name": "read", "arguments": {"file_path": "/etc/hostname"}}
```

Команды (`command`): `ls`, `show`, `new`, `rename`, `message`, `steer`, `note`, `cancel`,
`search`, `cat`, `prompt`, `tools_list`, `tools_show`, `tools_call`. `session` — полный id,
уникальный префикс или подстрока заголовка; **по умолчанию берётся сессия вызывающего агента**
(`exec.agent.session.id`), так что `dshcli("show")`, `dshcli("note"...)`, `dshcli("cat")` работают
со своей сессией без указания id. `cat` возвращает текстовый транскрипт, `prompt` — текст
промпта (или секции при `sections: true`), остальные — JSON-результат. Ошибки — обычным
исключением инструмента (isError).

Рекурсия возможна (`tools_call` может вызвать и сам `dshcli`, и любой другой инструмент), как и
доступ к чужим сессиям, если указать их id явно: ограничений пока нет — это модель поведения
владельца, как и у CLI через bash.

## Хуки для плагинов DSH

Плагин предоставляет сервис `dshcli` (cordis: `inject = { dshcli: null }`):

```js
ctx.inject(['dshcli'], (ctx) => {
  const off = ctx.dshcli.hooks.on('session.created', (data) => {
    // data: { sessionId, cwd, createdAt, parentSessionId }
  })
})
```

Или через cordis-события: `ctx.on('dshcli/session-created', (data) => ...)`.
Наружу, в сокет, те же события уходят под тем же именем: `{"event":"session.created","data":{...}}`.

| Событие | Когда | data |
| --- | --- | --- |
| `session.created` | сессия вошла в store (`session/created`) | `{sessionId, cwd, createdAt, parentSessionId}` |
| `session.disposed` | сессия ушла из store (`session/disposed`) | `{sessionId}` |
| `agent.created` | агент создан; `source`: `startup` (новый), `resume`, `clear`, `compact` | `{sessionId, source, cwd}` |
| `agent.disposed` | агент выгружен | `{sessionId}` |
| `agent.status` | смена `idle`/`running` | `{sessionId, status}` |
| `session.title` | событие `session/title` | `{sessionId, title}` |
| `session.message` | пользовательское сообщение в логе (`source.kind === "user"`; заметки и runtime-контекст не считаются) | `{sessionId, time, source}` |
| `tool.result` | инструмент завершился — ровно один раз на вызов (в т.ч. `tools call`) | `{sessionId, name, callId, isError, code}` |

`session.created` срабатывает и на подъёме существующей сессии; «новый ли это разговор» —
`agent.created` с `source: "startup"`.

## Разработка и тесты

```sh
node test/test.mjs                 # протокол плагина на фейковом ctx (~80 проверок)
python3 test/cli_test.py           # CLI end-to-end против фейкового хоста (~185 проверок, включая mcp-мост и тул dshcli; сам тест на Python)
node test/serve-fake.mjs /tmp/x.sock   # фейковый хост для ручных проверок CLI
```

`test/cli_test.py` сам поднимает `serve-fake.mjs` на временном сокете и проверяет почти все
команды: форматы text/json/yaml, `-i`, stdin, коды возврата (0/1), `tools call` (включая
ошибку инструмента), `cat` (пагинация, вложения, `--all`, `--reasoning`), `prompt`
(секции/источники), `watch`, автодополнение, `completion` и локализацию (ru/en). Живые проверки (реальный хост,
реальные вложения, hot-reload) делались вручную.

Исходники: `index.mjs` (плагин), `cli/dshcli` (клиент), `test/`.
