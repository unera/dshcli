/**
 * dshcli — the host half: a unix-socket gateway into a running DSH host.
 *
 * The plugin opens a unix socket (default `~/.dshcli.sock`) and serves one
 * line-delimited JSON request per request line:
 *
 *   -> {"id":"1","method":"session.list","params":{}}
 *   <- {"id":"1","ok":true,"result":{"items":[...]}}
 *
 * Methods live in {@link METHODS}; hooks in {@link EVENTS}. Other plugins can
 * subscribe in-process through the `dshcli` service (`ctx.dshcli.hooks.on`)
 * or through cordis events (`ctx.on('dshcli/session-created', ...)`), and the
 * CLI can subscribe over the socket with the `subscribe` method (`dshcli watch`).
 *
 * @module @dr-co/dshcli
 */
import { createServer, connect } from 'node:net'
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'

/** Stable Loader identity; must equal the package name so bundle rows agree. */
export const name = 'dshcli'

export const VERSION = '0.6.0'

/** Services the dispatcher touches; every one must be declared here. */
export const inject = {
  tools: null,
  agents: null,
  sessionController: null,
  attachments: null,
  sessions: null,
  systemPrompt: null,
  workspaceController: null,
  workspaceRegistry: null,
  shellEnv: null,
  permissionPresets: null,
}

export const Config = z.object({
  socketPath: z.string().default('')
    .description('Unix socket path. Empty means $DSHCLI_SOCKET, else ~/.dshcli.sock.'),
})

/** Hook event names delivered to in-process hooks and socket subscribers. */
export const EVENTS = [
  'session.created',
  'session.disposed',
  'agent.created',
  'agent.disposed',
  'agent.status',
  'session.title',
  'session.message',
  'tool.result',
]

/** Order of the dshcli section: after the tool-sdk guidance, before deliverables. */
export const PROMPT_SECTION_NAME = 'dshcli'
export const PROMPT_SECTION_ORDER = 5200

/** Model-facing text about the CLI: scripts can talk to DSH through it. */
export const PROMPT_TEXT = `## CLI dshcli

На этой машине в PATH есть утилита \`dshcli\` — CLI к запущенному DSH (unix-сокет,
форматы \`-o text|json|yaml\` и \`-i json|yaml\`, код возврата 0/1). Через неё любая
программа или скрипт на хосте (cron, сервис, фоновый процесс) может говорить с DSH,
а ты — управлять сессиями и вызывать инструменты из shell:

- \`dshcli prompt\` — системный промпт (с \`-o yaml\` видно, какая часть откуда);
- \`dshcli ls\` — сессии (state, id, title, cwd); \`dshcli session show <sess>\`;
- \`dshcli session message <sess> "текст"\` — сообщение пользователя в сессию
  (wake; возвращает turn и messageId);
- \`dshcli session note <sess> "текст"\` — записка от плагина dshcli: не сообщение
  пользователя (source kind dshcli, form notice), но тоже будит сессию и запускает
  ход; \`--no-wake\` — контекстная заметка без пробуждения (доедет на следующем ходу);
- \`dshcli session cancel <sess>\`, \`dshcli session archive <sess> [--stop]\`,
  \`dshcli session unarchive <sess>\`, \`dshcli session rename <sess> "заголовок"\`,
  \`dshcli session new "заголовок" [--cwd DIR]\`;
- \`dshcli cat <sess> [--attachments DIR] [--reasoning] [--all]\` — весь лог сессии;
- \`dshcli tools list [--session <sess>]\`, \`dshcli tools show <имя>\`,
  \`dshcli tools call <имя> [--session <sess>]\` (аргументы JSON/YAML со stdin
  или аргумента) — прямой вызов инструмента вне хода модели;
- \`dshcli watch [событие...]\` — поток хуков (session.created, agent.status,
  session.title, session.message, tool.result и др.);
- \`dshcli rpc <метод> [params]\`, \`dshcli help [команда]\`.

Тот же набор доступен как встроенный инструмент \`dshcli\` (аргумент \`command\`: ls, show, new,
rename, message, steer, note, cancel, archive, unarchive, search, cat, prompt, tools_list, tools_show, tools_call;
\`session\` по умолчанию — твоя сессия).

\`<sess>\` — полный id, уникальный префикс id или уникальная подстрока заголовка.
Типовой приём для фоновых программ: вызвать \`dshcli session note <эта-сессия> "текст"\`,
чтобы разбудить сессию и сообщить результат работы, или \`dshcli tools call ...\`
для вызова инструмента.`

/** Interpolate simple {{name}} prompt variables the way the host renderer does (lenient). */
function interpolatePrompt (text, variables) {
  if (typeof text !== 'string' || text.indexOf('{{') === -1) return text
  let out = ''
  let last = 0
  for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
    const match = /^\{\{([a-z][a-z0-9_]*)\}\}/.exec(text.slice(open))
    if (match === null) {
      out += text.slice(last, open + 2)
      last = open + 2
      continue
    }
    const name = match[1]
    const value = variables !== null && typeof variables === 'object' ? variables[name] : undefined
    out += text.slice(last, open) + (typeof value === 'string' ? value : match[0])
    last = open + match[0].length
  }
  return out + text.slice(last)
}

/** Freeze a plain JSON value recursively, the way DSH freezes identified messages. */
function deepFreeze (value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** RPC-level failure with a stable machine code. */
export class RpcError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}

/** Resolve the socket path from config, env, or the default. */
export function resolveSocketPath (config, env = process.env) {
  const configured = typeof config?.socketPath === 'string' ? config.socketPath.trim() : ''
  if (configured) return configured
  const fromEnv = typeof env.DSHCLI_SOCKET === 'string' ? env.DSHCLI_SOCKET.trim() : ''
  if (fromEnv) return fromEnv
  return join(homedir(), '.dshcli.sock')
}

function titleOf (item) {
  return item?.projections?.values?.title ?? item?.title ?? null
}

function stateOf (item) {
  if (item?.running) return 'run'
  if (item?.agentAvailable) return 'ok'
  return 'cold'
}

/** Map the host permission preset name to a dshcli access level. */
export function accessForPresetName (presetName) {
  if (presetName === 'read-only') return 'ro'
  if (presetName === 'workspace-write') return 'rw'
  if (presetName === 'danger-full-access') return 'full'
  // Unknown/custom presets: treat as read-only unless the name says otherwise.
  if (typeof presetName === 'string') {
    if (presetName.includes('full')) return 'full'
    if (presetName.includes('write')) return 'rw'
    if (presetName.includes('read')) return 'ro'
  }
  return 'ro'
}

/** Validate an access level coming from a request; empty means full (the socket owner). */
export function normalizeAccessLevel (value) {
  if (value === undefined || value === null || value === '') return 'full'
  if (value === 'ro' || value === 'rw' || value === 'full') return value
  throw new RpcError('bad-request', `access must be "ro", "rw" or "full", got ${JSON.stringify(value)}`)
}

/**
 * Build the request dispatcher bound to one host context.
 * @param ctx - host context with `tools` and `sessionController`.
 * @param options - optional hook sink (`fire(event, data)`).
 * @returns `handle(method, params, context)` returning the JSON result.
 */
export function createDispatcher (ctx, options = {}) {
  const fire = typeof options.fire === 'function' ? options.fire : () => {}

  async function summaryItems () {
    const value = await ctx.sessionController.list({}, new AbortController().signal)
    return Array.isArray(value?.items) ? value.items : []
  }

  function archivedSet () {
    const list = ctx.workspaceRegistry?.archivedSessionIds
    return new Set(Array.isArray(list) ? list : [])
  }

  function enrich (item) {
    return { ...item, title: titleOf(item), state: stateOf(item), archived: archivedSet().has(item.sessionId) }
  }

  /** Resolve a session ref, falling back to the raw id for archived sessions not in the list. */
  async function resolveSessionRef (ref) {
    try {
      return await resolveSessionId(ref)
    } catch (error) {
      if (error instanceof RpcError && error.code === 'session-not-found' && typeof ref === 'string' && ref.trim() !== '') {
        const raw = ref.trim()
        if (raw.startsWith('session-') || archivedSet().has(raw)) return raw
      }
      throw error
    }
  }

  async function resolveSessionId (ref) {
    if (typeof ref !== 'string' || ref.trim() === '') {
      throw new RpcError('bad-request', 'sessionId is required')
    }
    const needle = ref.trim()
    const items = await summaryItems()
    if (items.some(item => item.sessionId === needle)) return needle
    const bare = needle.startsWith('session-') ? needle.slice('session-'.length) : needle
    const prefixed = items.filter(item => {
      const id = item.sessionId
      return id === needle || id === `session-${bare}` || id.startsWith(`session-${bare}`) || id.startsWith(needle)
    })
    if (prefixed.length === 1) return prefixed[0].sessionId
    if (prefixed.length > 1) {
      throw new RpcError('ambiguous-session',
        `ambiguous session prefix ${JSON.stringify(needle)}: ${prefixed.map(i => i.sessionId).join(' ')}`)
    }
    const lower = needle.toLowerCase()
    const titled = items.filter(item => (titleOf(item) ?? '').toLowerCase().includes(lower))
    if (titled.length === 1) return titled[0].sessionId
    if (titled.length > 1) {
      throw new RpcError('ambiguous-session',
        `session reference ${JSON.stringify(needle)} matches several titles: ${titled.map(i => i.sessionId).join(' ')}`)
    }
    throw new RpcError('session-not-found', `no such session: ${needle}`)
  }

  async function agentFor (sessionId) {
    const resolved = await resolveSessionId(sessionId)
    const result = await ctx.sessionController.resolveAgent(resolved)
    if (result && result.error) {
      const err = result.error
      throw new RpcError(err.code ?? 'resolve-failed', err.message ?? String(err))
    }
    if (!result || !result.agent) {
      throw new RpcError('resolve-failed', `cannot resolve a live agent for ${resolved}`)
    }
    return { sessionId: resolved, agent: result.agent }
  }

  function textContent (params) {
    if (Array.isArray(params.content) && params.content.length > 0) return params.content
    const text = typeof params.text === 'string' ? params.text : ''
    if (text.trim() === '') throw new RpcError('bad-request', 'prompt needs non-empty text')
    return [{ type: 'text', text }]
  }

  /** Nearest turn boundary from the log end: whether a turn is open and its number. */
  function turnState (session) {
    const end = Number(session?.seq ?? 0)
    let seq = end
    while (seq > 0) {
      const from = Math.max(0, seq - 1000)
      const events = session?.snapshotEvents?.(from, seq) ?? []
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (event?.type === 'turn/start') {
          return { open: true, lastTurn: typeof event.data?.turn === 'number' ? event.data.turn : 0 }
        }
        if (event?.type === 'turn/end') {
          return { open: false, lastTurn: typeof event.data?.turn === 'number' ? event.data.turn : 0 }
        }
      }
      seq = from
    }
    return { open: false, lastTurn: 0 }
  }

  function inboxLists (agent) {
    return {
      nextTurn: agent?.inbox?.nextTurn ?? [],
      nextStep: agent?.inbox?.nextStep ?? [],
    }
  }

  /** Find the durable user/message of a prompt and the turn it belongs to (bounded tail scan). */
  function findLoggedPrompt (session, requestId) {
    const end = Number(session?.seq ?? 0)
    let seq = end
    let scanned = 0
    let foundId = null
    while (seq > 0 && scanned < 1500) {
      const from = Math.max(0, seq - 500)
      const events = session?.snapshotEvents?.(from, seq) ?? []
      scanned += seq - from
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (foundId === null && event?.type === 'user/message' && event.data?.source?.rpcId === requestId) {
          foundId = event.data?.id ?? 'unknown'
          continue
        }
        if (foundId !== null && event?.type === 'turn/start') {
          return {
            messageId: foundId === 'unknown' ? null : foundId,
            turn: typeof event.data?.turn === 'number' ? event.data.turn : null,
          }
        }
      }
      seq = from
    }
    return foundId === null ? null : { messageId: foundId === 'unknown' ? null : foundId, turn: null }
  }

  /** Where an admitted prompt is right now and which turn it belongs to. */
  function promptPlace (agent, requestId, mode) {
    const { nextTurn, nextStep } = inboxLists(agent)
    const state = turnState(agent?.session)
    const inTurnIndex = nextTurn.findIndex(message => message?.source?.rpcId === requestId)
    if (inTurnIndex !== -1) {
      return {
        messageId: nextTurn[inTurnIndex].id ?? null,
        turn: state.lastTurn + inTurnIndex + 1,
        queued: true,
        location: 'nextTurn',
      }
    }
    const inStep = nextStep.find(message => message?.source?.rpcId === requestId)
    if (inStep !== undefined) {
      const turn = mode === 'steer'
        ? (state.open ? state.lastTurn : state.lastTurn + 1)
        : state.lastTurn + 1
      return { messageId: inStep.id ?? null, turn, queued: false, location: 'nextStep' }
    }
    const logged = findLoggedPrompt(agent?.session, requestId)
    if (logged !== null) {
      return {
        messageId: logged.messageId,
        turn: logged.turn ?? (state.open ? state.lastTurn : state.lastTurn + 1),
        queued: false,
        location: 'logged',
      }
    }
    return null
  }

  /** Poll briefly for an admitted prompt: a waking agent may claim it before it reaches the log. */
  async function describePrompt (agent, requestId, mode) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const place = promptPlace(agent, requestId, mode)
      if (place !== null) return place
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return { messageId: null, turn: null, queued: false, location: null }
  }

  const ACTIONS = {
    async session_list (params = {}) {
      const items = await summaryItems()
      return { items: items.map(enrich) }
    },

    async session_show (params) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const items = await summaryItems()
      const item = items.find(row => row.sessionId === sessionId)
      if (!item) throw new RpcError('session-not-found', `no such session: ${sessionId}`)
      return { item: enrich(item) }
    },

    async session_create (params = {}) {
      const request = {}
      if (params.cwd !== undefined && params.cwd !== null && params.cwd !== '') request.cwd = String(params.cwd)
      const workspaceId = params.workspaceId ?? params.workspace
      if (workspaceId !== undefined && workspaceId !== null && workspaceId !== '') {
        if (request.cwd !== undefined) throw new RpcError('bad-request', 'cwd and workspaceId are mutually exclusive')
        request.workspaceId = String(workspaceId)
      }
      const agentPreset = params.agentPreset ?? params.preset
      if (agentPreset !== undefined && agentPreset !== null && agentPreset !== '') {
        request.agentPreset = String(agentPreset)
      }
      if (params.sessionId !== undefined && params.sessionId !== null && params.sessionId !== '') {
        request.sessionId = String(params.sessionId)
      }
      const value = await ctx.sessionController.create(request)
      // Tell persona plugins that this session was created by the CLI
      // (dsh-assistants listens and remembers transport 'cli').
      try { ctx.emit('dshcli/session-bind', { sessionId: value.sessionId, transport: 'cli' }) } catch {}
      const result = { sessionId: value.sessionId }
      if (value.agentPreset !== undefined) result.agentPreset = value.agentPreset
      const title = typeof params.title === 'string' ? params.title.trim() : ''
      if (title !== '') {
        const renamed = await ctx.sessionController.rename({ sessionId: value.sessionId, title })
        result.title = renamed?.title ?? title
      }
      return result
    },

    async session_rename (params = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const title = typeof params.title === 'string' ? params.title.trim() : ''
      if (title === '') throw new RpcError('bad-request', 'title is required')
      const value = await ctx.sessionController.rename({ sessionId, title })
      return { sessionId, title: value?.title ?? title, seq: value?.seq ?? null }
    },

    async session_message (params = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      if (params.mode !== undefined && params.mode !== null && params.mode !== 'queue' && params.mode !== 'steer') {
        throw new RpcError('bad-request', `mode must be "queue" or "steer", got ${JSON.stringify(params.mode)}`)
      }
      const mode = params.mode === 'steer' ? 'steer' : 'queue'
      const requestId = randomUUID()
      const request = {
        requestId,
        sessionId,
        mode,
        content: textContent(params),
      }
      if (typeof params.clientTimeZone === 'string' && params.clientTimeZone !== '') {
        request.clientTimeZone = params.clientTimeZone
      }
      const value = await ctx.sessionController.prompt(request, new AbortController().signal)
      const agent = ctx.agents.get(sessionId)
      const where = agent === undefined
        ? { messageId: null, turn: null, queued: false, location: null }
        : await describePrompt(agent, requestId, mode)
      return {
        sessionId,
        mode,
        accepted: value?.accepted === true,
        messageId: where.messageId,
        turn: where.turn,
        queued: where.queued,
      }
    },

    async session_note (params = {}) {
      const { sessionId, agent } = await agentFor(params.sessionId ?? params.session)
      const text = typeof params.text === 'string' ? params.text : ''
      if (text.trim() === '') throw new RpcError('bad-request', 'note text is required')
      const firstLine = text.split('\n').map(line => line.trim()).find(line => line !== '') ?? ''
      const summary = firstLine.length > 120 ? firstLine.slice(0, 119) + '…' : firstLine
      // Same shape as @deepseek-ai/dsh-llm createUserMessage(); built locally so
      // the plugin keeps a single dependency (schemastery) in the profile tree.
      const message = deepFreeze(structuredClone({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'dshcli', form: 'notice', summary },
      }))
      if (params.wake !== undefined && typeof params.wake !== 'boolean') {
        throw new RpcError('bad-request', 'wake must be a boolean')
      }
      const wake = params.wake !== false && params['no-wake'] !== true
      const statusBefore = agent.status
      const state = turnState(agent.session)
      const { nextTurn } = inboxLists(agent)
      const ahead = nextTurn.length
      if (!wake) {
        agent.inject(message)
        if (statusBefore === 'idle' && ctx.sessions !== undefined && typeof ctx.sessions.flush === 'function') {
          try { await ctx.sessions.flush(agent.session) } catch {}
        }
        return {
          sessionId,
          messageId: message.id,
          wake: false,
          pending: true,
          delivered: 'next-step',
          status: statusBefore,
        }
      }
      agent.followup(message)
      let persisted = null
      if (ctx.sessions !== undefined && typeof ctx.sessions.flush === 'function') {
        try { persisted = await ctx.sessions.flush(agent.session) } catch { persisted = null }
      }
      return {
        sessionId,
        messageId: message.id,
        wake: true,
        accepted: true,
        turn: state.lastTurn + ahead + 1,
        queued: statusBefore === 'running' || state.open,
        persisted,
        status: statusBefore,
      }
    },

    async session_cancel (params = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const value = await ctx.sessionController.cancel({ sessionId })
      return { sessionId, cancelled: value?.accepted === true, accepted: value?.accepted === true }
    },

    async session_archive (params = {}) {
      const sessionId = await resolveSessionRef(params.sessionId ?? params.session)
      const request = { sessionId }
      if (params.stopActivity === true) request.stopActivity = true
      const value = await ctx.workspaceController.archiveSession(request)
      return { sessionId, archived: true, archivedSessionIds: value?.archivedSessionIds ?? [] }
    },

    async session_unarchive (params = {}) {
      const sessionId = await resolveSessionRef(params.sessionId ?? params.session)
      const value = await ctx.workspaceController.unarchiveSession({ sessionId })
      return { sessionId, archived: false, archivedSessionIds: value?.archivedSessionIds ?? [] }
    },

    async session_search (params = {}) {
      const query = typeof params.query === 'string' ? params.query : ''
      if (query.trim() === '') throw new RpcError('bad-request', 'query is required')
      const value = await ctx.sessionController.search({ query }, new AbortController().signal)
      return { items: value?.items ?? [], hasMore: value?.hasMore === true }
    },

    async prompt_get (params = {}, context = {}) {
      let agent
      let sessionId = null
      if (params.sessionId !== undefined || params.session !== undefined) {
        const resolved = await agentFor(params.sessionId ?? params.session)
        agent = resolved.agent
        sessionId = resolved.sessionId
      }
      const assembleContext = agent === undefined
        ? {}
        : {
            agent,
            session: agent.session,
            scope: agent,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          }
      const assembly = await ctx.systemPrompt.assemble(assembleContext)
      const variables = assembly?.variables ?? {}
      const sections = []
      for (const section of assembly?.sections ?? []) {
        if (section?.retire === true) continue
        const raw = typeof section?.text === 'string' ? section.text : ''
        const rendered = section?.interpolate === false ? raw : interpolatePrompt(raw, variables)
        const text = rendered.trim()
        if (text === '') continue
        sections.push({ name: section.name, order: section.order ?? 0, text, ...(section.complete === true ? { complete: true } : {}) })
      }
      const contexts = []
      for (const entry of assembly?.contexts ?? []) {
        const raw = typeof entry?.text === 'string' ? entry.text : ''
        const rendered = entry?.interpolate === false ? raw : interpolatePrompt(raw, variables)
        if (rendered.length > 0) contexts.push({ name: entry.name, text: rendered })
      }
      const tools = (assembly?.tools ?? []).map(tool => tool.name)
      return {
        sessionId,
        prompt: sections.map(section => section.text).join('\n\n'),
        sections,
        contexts,
        tools,
      }
    },

    async session_page (params = {}, context = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const request = { address: { kind: 'session', sessionId } }
      for (const key of ['throughSeq', 'beforeSeq', 'maxMessages']) {
        if (params[key] !== undefined && params[key] !== null) request[key] = params[key]
      }
      if (request.maxMessages === undefined) request.maxMessages = 50
      const signal = context.signal ?? new AbortController().signal
      return await ctx.sessionController.page(request, signal)
    },

    async session_attachment (params = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const ref = params.attachment
      if (ref === null || typeof ref !== 'object' || typeof ref.attachmentId !== 'string' || ref.attachmentId === '') {
        throw new RpcError('bad-request', 'attachment reference is required')
      }
      if (typeof ref.mediaType === 'string') {
        const value = await ctx.sessionController.attachment({ sessionId, attachment: ref })
        return { sessionId, attachment: value?.attachment ?? ref, data: value?.data ?? null }
      }
      const store = ctx.attachments
      if (store !== undefined && typeof store.readFileStream === 'function') {
        const chunks = []
        for await (const chunk of store.readFileStream(ref, new AbortController().signal)) {
          chunks.push(Buffer.from(chunk))
        }
        return { sessionId, attachment: ref, data: Buffer.concat(chunks).toString('base64') }
      }
      throw new RpcError('attachment-unavailable', `cannot read attachment ${ref.attachmentId}`)
    },

    async tool_list (params = {}) {
      let agent
      if (params.sessionId !== undefined || params.session !== undefined) {
        agent = (await agentFor(params.sessionId ?? params.session)).agent
      }
      const raw = typeof ctx.tools.getAll === 'function'
        ? ctx.tools.getAll(agent)
        : typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas(agent) : []
      const tools = (raw ?? []).map(tool => ({
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters ?? {},
      }))
      return { tools }
    },

    async tool_describe (params = {}) {
      const toolName = typeof params.name === 'string' ? params.name : ''
      if (toolName === '') throw new RpcError('bad-request', 'name is required')
      let agent
      if (params.sessionId !== undefined || params.session !== undefined) {
        agent = (await agentFor(params.sessionId ?? params.session)).agent
      }
      const definition = ctx.tools.get(toolName, agent)
      if (definition === undefined) {
        throw new RpcError('tool-not-found', agent === undefined
          ? `unknown tool: ${toolName}`
          : `tool ${toolName} is not available in this session`)
      }
      const result = {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters ?? {},
      }
      if (definition.timeoutMs !== undefined) result.timeoutMs = definition.timeoutMs
      if (definition.output?.schema !== undefined) result.outputSchema = definition.output.schema
      return result
    },

    async tool_call (params = {}, context = {}) {
      const toolName = typeof params.name === 'string' ? params.name : ''
      if (toolName === '') throw new RpcError('bad-request', 'name is required')
      const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments
      let agent
      let sessionId = null
      if (params.sessionId !== undefined || params.session !== undefined) {
        const resolved = await agentFor(params.sessionId ?? params.session)
        agent = resolved.agent
        sessionId = resolved.sessionId
      }
      const signal = context.signal ?? new AbortController().signal
      const callId = `dshcli-${randomUUID()}`
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
        signal,
        ...(agent === undefined ? {} : { agent }),
      })
      const outcome = batch?.results?.[0]?.result
      if (outcome === undefined) throw new RpcError('internal', `tool ${toolName} produced no result`)
      const result = {
        callId,
        name: toolName,
        sessionId,
        isError: outcome.isError === true,
        content: outcome.content ?? [],
      }
      if (outcome.isError === true && outcome.error !== undefined) result.error = outcome.error
      if (outcome.isError !== true && outcome.value !== undefined) result.value = outcome.value
      if (outcome.meta !== undefined) result.meta = outcome.meta
      // The host emits `tools/result` for every executed call; the hook listener
      // registered in apply() forwards it as `tool.result` (fire here would double it).
      return result
    },
  }


  const ACCESS_RANK = { ro: 0, rw: 1, full: 2 }
  const READ_ACTIONS = new Set(['session_list', 'session_show', 'session_search', 'session_page', 'session_attachment', 'prompt_get', 'tool_list', 'tool_describe'])
  const WRITE_ACTIONS = new Set(['session_message', 'session_note', 'session_cancel', 'session_rename', 'session_archive'])

  async function enforceAccess (action, args, context) {
    const access = context.access ?? 'full'
    if (access === 'full') return
    if (READ_ACTIONS.has(action)) {
      if (ACCESS_RANK[access] < ACCESS_RANK.ro) throw new RpcError('forbidden', `${action} requires access "ro"`)
      return
    }
    if (action === 'session_create' || action === 'session_unarchive') {
      throw new RpcError('forbidden', `${action} requires access "full" (caller has "${access}")`)
    }
    if (WRITE_ACTIONS.has(action)) {
      if (ACCESS_RANK[access] < ACCESS_RANK.rw) {
        throw new RpcError('forbidden', `${action} requires access "rw" or "full" (caller has "${access}")`)
      }
      const target = await resolveSessionId(args.sessionId ?? args.session)
      if (context.callerSession === null || context.callerSession === '') {
        throw new RpcError('forbidden', `${action} on a session requires access "full" when the caller session is unknown`)
      }
      if (target !== context.callerSession) {
        throw new RpcError('forbidden', `${action} on another session requires access "full"`)
      }
      return
    }
    if (action === 'tool_call') {
      if (ACCESS_RANK[access] < ACCESS_RANK.rw) {
        throw new RpcError('forbidden', 'tool_call requires access "rw" or "full"')
      }
      if (args.sessionId === undefined && args.session === undefined) {
        throw new RpcError('forbidden', 'unscoped tool_call requires access "full"')
      }
      const target = await resolveSessionId(args.sessionId ?? args.session)
      if (context.callerSession === null || context.callerSession === '' || target !== context.callerSession) {
        throw new RpcError('forbidden', 'tool_call on another session requires access "full"')
      }
      return
    }
    throw new RpcError('forbidden', `${action} requires access "full"`)
  }

  async function runAction (action, args, context = {}) {
    const params = args === null || typeof args !== 'object' || Array.isArray(args) ? {} : args
    const effective = { access: 'full', callerSession: null, ...context }
    await enforceAccess(action, params, effective)
    return ACTIONS[action](params, effective)
  }

  const TOOL_SPECS = {
    session_list: {
      description: 'List DSH sessions (id, state run/ok/cold, title, cwd, projections).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    session_show: {
      description: 'Show one session row with all its parameters (title, cwd, projections).',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Full id, unique id prefix, or unique title substring.' } }, required: ['sessionId'] },
    },
    session_create: {
      description: 'Create (or reuse a blank) session; optional title is applied with session_rename right away.',
      inputSchema: { type: 'object', properties: {
        title: { type: 'string' },
        cwd: { type: 'string', description: 'Working directory; exclusive with workspaceId.' },
        workspaceId: { type: 'string' },
        workspace: { type: 'string', description: 'Alias of workspaceId.' },
        agentPreset: { type: 'string' },
        preset: { type: 'string', description: 'Alias of agentPreset.' },
        sessionId: { type: 'string', description: 'Blank session to reuse.' },
      } },
    },
    session_rename: {
      description: 'Set the session title.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, title: { type: 'string' } }, required: ['sessionId', 'title'] },
    },
    session_message: {
      description: 'Send a user message (prompt) to a session: mode queue (default) or steer. Returns turn and messageId.',
      inputSchema: { type: 'object', properties: {
        sessionId: { type: 'string' }, text: { type: 'string' },
        content: { type: 'array', items: { type: 'object' }, description: 'Explicit content parts (alternative to text).' },
        mode: { type: 'string', enum: ['queue', 'steer'] },
        clientTimeZone: { type: 'string' },
      }, required: ['sessionId'] },
    },
    session_note: {
      description: 'Send a note (source kind dshcli, form notice; not a user message). Wakes the session by default; wake=false queues it as next-step context only.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, text: { type: 'string' }, wake: { type: 'boolean' } }, required: ['sessionId', 'text'] },
    },
    session_cancel: {
      description: 'Cancel the active turn of a session (pending inbox stays).',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    },
    session_archive: {
      description: 'Archive a session (hides it from the active lists; running work refuses the archive unless stopActivity is true).',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, stopActivity: { type: 'boolean', description: 'Stop the turn, subagents, jobs and schedules instead of refusing an active session.' } }, required: ['sessionId'] },
    },
    session_unarchive: {
      description: 'Restore an archived session (idempotent).',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    },
    session_search: {
      description: 'Search session message content.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
    session_page: {
      description: 'Read one cold-safe, message-aligned backwards history page of a session. Covers a live or a cold session.',
      inputSchema: { type: 'object', properties: {
        sessionId: { type: 'string' }, throughSeq: { type: 'number' }, beforeSeq: { type: 'number' }, maxMessages: { type: 'number' },
      }, required: ['sessionId'] },
    },
    session_attachment: {
      description: 'Read one image or file attachment referenced by a session history (base64 data).',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, attachment: { type: 'object' } }, required: ['sessionId', 'attachment'] },
    },
    prompt_get: {
      description: 'Assemble the system prompt: global, or for a session agent. Returns prompt text, sections with source names, runtime contexts and tool names.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
    },
    tool_list: {
      description: 'List agent tools: global registry, or the tools visible to a session agent.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
    },
    tool_describe: {
      description: 'Full description and JSON Schema of one agent tool.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, sessionId: { type: 'string' } }, required: ['name'] },
    },
    tool_call: {
      description: 'Invoke an agent tool directly, outside a model turn; optional sessionId binds it to that session agent.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' }, sessionId: { type: 'string' } }, required: ['name'] },
    },
  }

  const LEGACY_METHODS = {
    'session.list': 'session_list', 'session.show': 'session_show', 'session.create': 'session_create',
    'session.rename': 'session_rename', 'session.message': 'session_message', 'session.prompt': 'session_message',
    'session.note': 'session_note', 'session.cancel': 'session_cancel', 'session.search': 'session_search',
    'session.archive': 'session_archive', 'session.unarchive': 'session_unarchive',
    'session.page': 'session_page', 'session.attachment': 'session_attachment', 'prompt.get': 'prompt_get',
    'tool.list': 'tool_list', 'tool.describe': 'tool_describe', 'tool.call': 'tool_call',
  }

  const SESSION_URI = /^dshcli:\/\/session\/([^/]+)(?:\/(history|prompt))?$/

  function parseSessionUri (uri) {
    const match = SESSION_URI.exec(typeof uri === 'string' ? uri : '')
    if (match === null) throw new RpcError('bad-request', `unknown resource uri: ${String(uri)}`)
    return { ref: decodeURIComponent(match[1]), kind: match[2] ?? 'summary' }
  }

  async function collectHistory (sessionId, context = {}) {
    const chunks = []
    let through
    let before
    for (;;) {
      const params = { sessionId, maxMessages: 200 }
      if (through !== undefined) params.throughSeq = through
      if (before !== undefined) params.beforeSeq = before
      const page = await runAction('session_page', params, context)
      const records = Array.isArray(page?.records) ? page.records : []
      if (through === undefined && page?.cursor !== undefined && page?.cursor !== null) through = page.cursor
      chunks.push(records)
      const seqs = records
        .filter(record => record?.type === 'event' && Number.isInteger(record?.event?.seq))
        .map(record => record.event.seq)
      if (page?.hasMore !== true || seqs.length === 0) break
      before = Math.min(...seqs)
      if (before <= 0) break
    }
    const records = []
    for (let index = chunks.length - 1; index >= 0; index--) records.push(...chunks[index])
    return records
  }

  async function readResource (params, context = {}) {
    const { ref, kind } = parseSessionUri(params?.uri)
    const sessionId = await resolveSessionId(ref)
    const uri = params.uri
    if (kind === 'prompt') {
      const value = await runAction('prompt_get', { sessionId }, context)
      return { contents: [{ uri, mimeType: 'text/plain', text: value.prompt ?? '' }] }
    }
    if (kind === 'history') {
      const records = await collectHistory(sessionId, context)
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ sessionId, records }) }] }
    }
    const value = await runAction('session_show', { sessionId }, context)
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(value.item ?? value) }] }
  }

  function statusValue () {
    return {
      name,
      version: VERSION,
      pid: process.pid,
      socket: options.socketPath ?? null,
      protocol: 'mcp',
      tools: Object.keys(TOOL_SPECS),
      events: EVENTS,
    }
  }

  async function callTool (params, context) {
    const toolName = typeof params?.name === 'string' ? params.name : ''
    if (toolName === '') throw new RpcError('bad-request', 'name is required')
    if (!Object.hasOwn(ACTIONS, toolName)) throw new RpcError('tool-not-found', `unknown tool: ${toolName}`)
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments
    if (typeof args !== 'object' || Array.isArray(args)) throw new RpcError('bad-request', 'tool arguments must be an object')
    try {
      const value = await runAction(toolName, args, context)
      return {
        content: [{ type: 'text', text: JSON.stringify(value ?? null) }],
        structuredContent: value ?? null,
        isError: false,
      }
    } catch (error) {
      const code = error instanceof RpcError
        ? error.code
        : (typeof error?.code === 'string' && error.code !== '' ? error.code : null)
      if (code === null) throw error
      const message = String(error?.message ?? error)
      return {
        content: [{ type: 'text', text: `${code}: ${message}` }],
        structuredContent: { code, message },
        isError: true,
      }
    }
  }

  async function watchEvents (params, context) {
    const wanted = Array.isArray(params?.events) && params.events.length > 0 ? params.events : ['*']
    for (const event of wanted) {
      if (event !== '*' && !EVENTS.includes(event)) {
        throw new RpcError('bad-request', `unknown event ${JSON.stringify(event)}; known: ${EVENTS.join(', ')}`)
      }
    }
    if (typeof context.subscribeEvents === 'function') context.subscribeEvents(wanted)
    return { subscribed: wanted }
  }

  return async function handle (method, params = {}, context = {}) {
    if (typeof method !== 'string' || method === '') throw new RpcError('bad-request', 'method is required')
    const p = params === null || typeof params !== 'object' || Array.isArray(params) ? {} : params

    if (typeof method === 'string' && method.startsWith('notifications/')) return {}
    if (method === 'initialize') {
      return {
        protocolVersion: typeof p.protocolVersion === 'string' && p.protocolVersion !== '' ? p.protocolVersion : '2025-06-18',
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: true, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name, version: VERSION },
      }
    }
    if (method === 'ping') return {}
    if (method === 'tools/list') {
      return {
        tools: Object.entries(TOOL_SPECS).map(([toolName, spec]) => ({
          name: toolName,
          description: spec.description,
          inputSchema: spec.inputSchema,
        })),
      }
    }
    if (method === 'tools/call') return await callTool(p, context)
    if (method === 'resources/list') {
      const items = await summaryItems()
      return {
        resources: items.map(item => ({
          uri: `dshcli://session/${item.sessionId}`,
          name: titleOf(item) || item.sessionId,
          description: `state=${stateOf(item)}${item.cwd ? ` cwd=${item.cwd}` : ''}`,
          mimeType: 'application/json',
        })),
      }
    }
    if (method === 'resources/templates/list') {
      return {
        resourceTemplates: [
          { uriTemplate: 'dshcli://session/{sessionId}', name: 'Session summary', mimeType: 'application/json' },
          { uriTemplate: 'dshcli://session/{sessionId}/history', name: 'Session history (raw events)', mimeType: 'application/json' },
          { uriTemplate: 'dshcli://session/{sessionId}/prompt', name: 'Session system prompt', mimeType: 'text/plain' },
        ],
      }
    }
    if (method === 'resources/read') return await readResource(p, context)
    if (method === 'resources/subscribe') {
      const { ref } = parseSessionUri(p.uri)
      const sessionId = await resolveSessionId(ref)
      if (typeof context.subscribeResource === 'function') context.subscribeResource(p.uri, sessionId)
      return {}
    }
    if (method === 'resources/unsubscribe') {
      if (typeof context.unsubscribeResource === 'function') context.unsubscribeResource(p.uri)
      return {}
    }
    if (method === 'prompts/list') return { prompts: [] }
    if (method === 'dshcli/status') return statusValue()
    if (method === 'dshcli/watch') return await watchEvents(p, context)
    if (method === 'methods') {
      return {
        methods: ['methods', 'initialize', 'ping', 'tools/list', 'tools/call', 'resources/list',
          'resources/templates/list', 'resources/read', 'resources/subscribe', 'resources/unsubscribe',
          'prompts/list', 'dshcli/status', 'dshcli/watch', ...Object.keys(TOOL_SPECS)],
        tools: Object.keys(TOOL_SPECS),
        events: EVENTS,
      }
    }
    if (Object.hasOwn(LEGACY_METHODS, method)) return await runAction(LEGACY_METHODS[method], p, context)
    if (Object.hasOwn(ACTIONS, method)) return await runAction(method, p, context)
    throw new RpcError('unknown-method', `unknown method: ${method}`)
  }
}

/** Model-facing tool `dshcli`: the CLI's command set as one native DSH tool. */
export const CLI_TOOL_NAME = 'dshcli'

export const CLI_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      enum: ['ls', 'show', 'new', 'rename', 'message', 'steer', 'note', 'cancel', 'archive', 'unarchive', 'search', 'cat', 'prompt', 'tools_list', 'tools_show', 'tools_call'],
      description: 'What to do: ls=list sessions; show=one session; new=create session; rename=set title; message=send user message (wakes session); steer=steer a running turn; note=plugin note (not a user message; wakes unless wake=false); cancel=cancel active turn; search=search session content; cat=full history transcript; prompt=system prompt; tools_list/tools_show/tools_call=agent tools.',
    },
    session: { type: 'string', description: 'Session id, unique id prefix, or unique title substring. Optional: session commands default to YOUR OWN session.' },
    title: { type: 'string', description: 'new/rename: session title.' },
    text: { type: 'string', description: 'message/steer/note: text to send.' },
    mode: { type: 'string', enum: ['queue', 'steer'], description: 'message: queue (default) or steer.' },
    wake: { type: 'boolean', description: 'note: true (default) wakes the session and runs a turn; false queues the note as next-step context without waking.' },
    stop: { type: 'boolean', description: 'archive: stop the running turn, subagents, jobs and schedules instead of refusing an active session.' },
    cwd: { type: 'string', description: 'new: working directory (exclusive with workspace).' },
    preset: { type: 'string', description: 'new: agent preset, e.g. assistant.' },
    workspace: { type: 'string', description: 'new: workspace id to join.' },
    query: { type: 'string', description: 'search: query text.' },
    reasoning: { type: 'boolean', description: 'cat: include reasoning blocks.' },
    all: { type: 'boolean', description: 'cat: include bookkeeping events (turns, steps, jobs, ...).' },
    max: { type: 'integer', description: 'cat: max messages per history page (default 200).' },
    sections: { type: 'boolean', description: 'prompt: return per-section breakdown instead of only the prompt text.' },
    name: { type: 'string', description: 'tools_show/tools_call: agent tool name.' },
    arguments: { type: 'object', description: 'tools_call: JSON arguments for the agent tool.', additionalProperties: true },
  },
  required: ['command'],
  additionalProperties: false,
}

const CLI_TOOL_OUTPUT = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    result: {},
  },
  required: ['command', 'result'],
  additionalProperties: false,
}

function renderTranscript (events, saved, showReasoning, showAll, headerTitle) {
  const lines = []
  let seenTitle = headerTitle
  const textOf = (blocks) => (blocks || []).map((block) => {
    if (block && typeof block === 'object' && block.type === 'text') return String(block.text ?? '')
    return JSON.stringify(block)
  }).join('\n')
  for (const event of events) {
    const etype = event.type
    const data = event.data || {}
    if (etype === 'session/title') {
      const title = data.title ?? ''
      if (title === seenTitle) continue
      seenTitle = title
      lines.push(`# title: ${title}`)
    } else if (etype === 'user/message') {
      lines.push('', '== user ==', ...String(textOf(data.content)).split('\n'))
    } else if (etype === 'assistant/message') {
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const blocks = Array.isArray(message.content) ? message.content : (Array.isArray(data.content) ? data.content : [])
      lines.push('', '== assistant ==')
      for (const block of blocks) {
        if (block && typeof block === 'object' && block.type === 'reasoning') {
          if (showReasoning) lines.push('[reasoning] ' + String(block.text ?? ''))
          continue
        }
        lines.push(...String(textOf([block])).split('\n'))
      }
    } else if (etype === 'tool/call') {
      lines.push('', `-- tool call ${data.name} --`)
      let args = data.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch {}
      }
      if (args !== null && typeof args === 'object') lines.push(JSON.stringify(args, null, 1))
      else if (args !== undefined && args !== null) lines.push(String(args))
    } else if (etype === 'tool/result') {
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const isError = Boolean(message.isError) || Boolean(data.isError)
      lines.push(`-- tool result${isError ? ' (error)' : ''} --`)
      lines.push(...String(textOf(message.content)).split('\n'))
    } else if (showAll) {
      lines.push(`[${event.seq}] ${etype} ${JSON.stringify(data)}`)
    }
  }
  return lines.join('\n')
}

/**
 * Build the `dshcli` tool definition: one model-facing entry point over the
 * same dispatcher the socket and CLI use.
 * @param dispatch - the host dispatcher from {@link createDispatcher}.
 */
export function createCliTool (dispatch, options = {}) {
  const accessForAgent = typeof options.accessForAgent === 'function' ? options.accessForAgent : () => 'full'

  async function invoke (toolName, args, toolContext) {
    const response = await dispatch('tools/call', { name: toolName, arguments: args }, toolContext)
    if (response && response.isError === true) {
      const structured = response.structuredContent || {}
      throw new Error(`${structured.code || 'error'}: ${structured.message || 'tool call failed'}`)
    }
    return response ? response.structuredContent : null
  }

  return {
    name: CLI_TOOL_NAME,
    description: [
      'Control this DSH host: sessions, messages, notes and agent tools (the dshcli CLI as a tool).',
      '',
      'Commands (put the name in `command`):',
      '- ls: list sessions (id, state, title, cwd).',
      '- show: one session summary. Session defaults to your own.',
      '- new: create a session; optional title, cwd, preset, workspace.',
      '- rename: set a session title.',
      '- message: send a user message to a session (wakes it; returns turn, messageId).',
      '- steer: steer a running turn at its next step (wakes an idle session).',
      '- note: send a plugin note (source dshcli/notice, NOT a user message). It wakes the session and runs a turn unless wake=false, which queues it as context for the next step without waking.',
      '- cancel: cancel the active turn.',
      '- archive: archive a session (hidden from active lists); stop=true stops running work instead of refusing.',
      '- unarchive: restore an archived session (idempotent).',
      '- search: search session message content.',
      '- cat: full session history transcript (reasoning?, all? include extra events).',
      '- prompt: system prompt (global without session; sections=true for attribution).',
      '- tools_list / tools_show / tools_call: inspect and invoke agent tools (arguments is the JSON object for tools_call; session defaults to your own).',
      '',
      'Any `session` may be a full id, a unique id prefix or a unique title substring; session commands default to YOUR session when it is omitted.',
    ].join('\n'),
    parameters: CLI_TOOL_PARAMETERS,
    output: {
      schema: CLI_TOOL_OUTPUT,
      render: (args, value) => {
        const result = value && typeof value === 'object' ? value.result : value
        if (args && args.command === 'cat' && result && typeof result.text === 'string') {
          return [{ type: 'text', text: result.text }]
        }
        if (args && args.command === 'prompt' && result && typeof result.prompt === 'string' && args.sections !== true) {
          return [{ type: 'text', text: result.prompt }]
        }
        return [{ type: 'text', text: JSON.stringify(result ?? null, null, 2) }]
      },
    },
    async execute (args, exec) {
      const command = typeof args?.command === 'string' ? args.command : ''
      if (command === '') throw new Error('bad-request: command is required')
      const callerSession = exec?.agent?.session?.id ?? exec?.agent?.id ?? null
      const toolContext = {
        signal: exec?.signal ?? new AbortController().signal,
        access: exec?.agent === undefined ? 'full' : accessForAgent(exec.agent),
        callerSession,
      }
      const explicit = typeof args.session === 'string' && args.session.trim() !== '' ? args.session.trim() : null
      const sessionRef = explicit ?? callerSession
      const needSession = () => {
        if (sessionRef === null || sessionRef === '') throw new Error('bad-request: session is required (set session; no calling session is available)')
        return sessionRef
      }
      let result
      if (command === 'ls') {
        result = await invoke('session_list', {}, toolContext)
      } else if (command === 'show') {
        result = await invoke('session_show', { sessionId: needSession() }, toolContext)
      } else if (command === 'new') {
        const params = {}
        if (typeof args.title === 'string' && args.title.trim() !== '') params.title = args.title.trim()
        if (typeof args.cwd === 'string' && args.cwd !== '') params.cwd = args.cwd
        if (typeof args.preset === 'string' && args.preset !== '') params.agentPreset = args.preset
        if (typeof args.workspace === 'string' && args.workspace !== '') params.workspaceId = args.workspace
        result = await invoke('session_create', params, toolContext)
      } else if (command === 'rename') {
        const title = typeof args.title === 'string' ? args.title.trim() : ''
        if (title === '') throw new Error('bad-request: title is required')
        result = await invoke('session_rename', { sessionId: needSession(), title }, toolContext)
      } else if (command === 'message' || command === 'steer') {
        const text = typeof args.text === 'string' ? args.text : ''
        if (text.trim() === '') throw new Error('bad-request: text is required')
        const mode = command === 'steer' ? 'steer' : (args.mode === 'steer' ? 'steer' : 'queue')
        result = await invoke('session_message', { sessionId: needSession(), text, mode }, toolContext)
      } else if (command === 'note') {
        const text = typeof args.text === 'string' ? args.text : ''
        if (text.trim() === '') throw new Error('bad-request: text is required')
        const params = { sessionId: needSession(), text }
        if (args.wake === false) params.wake = false
        result = await invoke('session_note', params, toolContext)
      } else if (command === 'cancel') {
        result = await invoke('session_cancel', { sessionId: needSession() }, toolContext)
      } else if (command === 'archive') {
        const params = { sessionId: needSession() }
        if (args.stop === true) params.stopActivity = true
        result = await invoke('session_archive', params, toolContext)
      } else if (command === 'unarchive') {
        result = await invoke('session_unarchive', { sessionId: needSession() }, toolContext)
      } else if (command === 'search') {
        const query = typeof args.query === 'string' ? args.query : ''
        if (query.trim() === '') throw new Error('bad-request: query is required')
        result = await invoke('session_search', { query }, toolContext)
      } else if (command === 'prompt') {
        const params = {}
        if (explicit !== null) params.sessionId = explicit
        else if (args.sections === true && callerSession !== null) params.sessionId = callerSession
        result = await invoke('prompt_get', params, toolContext)
      } else if (command === 'tools_list') {
        const params = {}
        if (sessionRef !== null && sessionRef !== '') params.sessionId = sessionRef
        result = await invoke('tool_list', params, toolContext)
      } else if (command === 'tools_show') {
        const name = typeof args.name === 'string' ? args.name : ''
        if (name === '') throw new Error('bad-request: name is required')
        const params = { name }
        if (sessionRef !== null && sessionRef !== '') params.sessionId = sessionRef
        result = await invoke('tool_describe', params, toolContext)
      } else if (command === 'tools_call') {
        const name = typeof args.name === 'string' ? args.name : ''
        if (name === '') throw new Error('bad-request: name is required')
        const toolArgs = args.arguments === undefined || args.arguments === null ? {} : args.arguments
        const params = { name, arguments: toolArgs }
        if (sessionRef !== null && sessionRef !== '') params.sessionId = sessionRef
        result = await invoke('tool_call', params, toolContext)
      } else if (command === 'cat') {
        const ref = needSession()
        const shown = await invoke('session_show', { sessionId: ref }, toolContext)
        const item = shown?.item || {}
        const sessionId = item.sessionId || ref
        const maxMessages = Number.isInteger(args.max) && args.max > 0 ? args.max : 200
        let through
        let before
        const chunks = []
        for (;;) {
          const params = { sessionId, maxMessages }
          if (through !== undefined) params.throughSeq = through
          if (before !== undefined) params.beforeSeq = before
          const page = await invoke('session_page', params, toolContext)
          const records = Array.isArray(page?.records) ? page.records : []
          if (through === undefined && page?.cursor !== undefined && page?.cursor !== null) through = page.cursor
          chunks.push(records)
          const seqs = records.filter(record => record?.type === 'event' && Number.isInteger(record?.event?.seq)).map(record => record.event.seq)
          if (page?.hasMore !== true || seqs.length === 0) break
          before = Math.min(...seqs)
          if (before <= 0) break
        }
        const records = []
        for (let index = chunks.length - 1; index >= 0; index--) records.push(...chunks[index])
        const seen = new Set()
        const events = []
        for (const record of records) {
          if (!record || record.type !== 'event' || !record.event) continue
          if (seen.has(record.event.seq)) continue
          seen.add(record.event.seq)
          events.push(record.event)
        }
        result = {
          sessionId,
          title: item.title ?? null,
          text: renderTranscript(events, {}, args.reasoning === true, args.all === true, item.title ?? null),
        }
      } else {
        throw new Error(`bad-request: unknown command ${JSON.stringify(command)}`)
      }
      return { command, result: result === undefined ? null : result }
    },
  }
}

/** One live socket connection: newline-delimited JSON-RPC 2.0 (MCP) framing. */
export function createSocketServer (ctx, options = {}) {
  const socketPath = options.socketPath
  const hooks = new Map()
  const connections = new Set()
  const sockets = new Set()
  const log = typeof options.log === 'function' ? options.log : () => {}

  function callHooks (event, data) {
    for (const key of [event, '*']) {
      const listeners = hooks.get(key)
      if (listeners === undefined) continue
      for (const listener of [...listeners]) {
        try {
          listener(data, event)
        } catch (error) {
          log('warn', `hook for ${event} threw: ${String(error?.message ?? error)}`)
        }
      }
    }
    try {
      ctx.emit(`dshcli/${event.replaceAll('.', '-')}`, data)
    } catch (error) {
      log('warn', `cordis emit for ${event} threw: ${String(error?.message ?? error)}`)
    }
    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : null
    for (const conn of connections) {
      if (conn.interests.size > 0 && (conn.interests.has('*') || conn.interests.has(event))) {
        conn.send({ jsonrpc: '2.0', method: 'notifications/dshcli/event', params: { event, data } })
      }
      if (sessionId !== null && conn.resources.size > 0) {
        for (const [uri, subscribedSession] of conn.resources) {
          if (subscribedSession === sessionId) {
            conn.send({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } })
          }
        }
      }
    }
  }

  const dispatch = createDispatcher(ctx, { fire: callHooks, socketPath })

  const server = createServer((socket) => {
    socket.setEncoding('utf8')
    let buffer = ''
    const interests = new Set()
    const resources = new Map()
    const pending = new Set()
    let closed = false
    const conn = {
      interests,
      resources,
      send (frame) {
        if (closed) return
        try {
          socket.write(JSON.stringify(frame) + '\n')
        } catch {}
      },
    }
    connections.add(conn)
    sockets.add(socket)

    function errorFrame (error) {
      let code = -32603
      let message = String(error?.message ?? error)
      let data
      if (error instanceof RpcError) {
        if (error.code === 'unknown-method') code = -32601
        else if (error.code === 'bad-request') code = -32602
        else code = -32000
        data = { code: error.code, message: error.message }
      } else if (typeof error?.code === 'string' && error.code !== '') {
        code = -32000
        data = { code: error.code, message }
      }
      return { code, message, ...(data === undefined ? {} : { data }) }
    }

    async function handleLine (line) {
      const trimmed = line.trim()
      if (trimmed === '') return
      let request
      try {
        request = JSON.parse(trimmed)
      } catch {
        conn.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      if (request === null || typeof request !== 'object' || Array.isArray(request)) {
        conn.send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
        return
      }
      const hasId = Object.hasOwn(request, 'id')
      const id = request.id
      const send = (frame) => {
        if (!hasId) return
        conn.send({ jsonrpc: '2.0', id: id === undefined ? null : id, ...frame })
      }
      const method = request.method
      if (typeof method !== 'string' || method === '') {
        send({ error: { code: -32600, message: 'Invalid Request: method must be a string' } })
        return
      }
      try {
        const controller = new AbortController()
        pending.add(controller)
        let result
        try {
          const params = request.params === undefined || request.params === null ? {} : request.params
          const meta = params && typeof params === 'object' && params._meta && typeof params._meta === 'object'
            ? params._meta.dshcli
            : undefined
          const access = normalizeAccessLevel(meta && typeof meta === 'object' ? meta.access : undefined)
          const callerSession = meta && typeof meta === 'object' && typeof meta.session === 'string' && meta.session.trim() !== ''
            ? meta.session.trim()
            : null
          result = await dispatch(method, params, {
            signal: controller.signal,
            access,
            callerSession,
            subscribeEvents (events) { for (const event of events) interests.add(event) },
            subscribeResource (uri, sessionId) { resources.set(uri, sessionId) },
            unsubscribeResource (uri) { resources.delete(uri) },
          })
        } finally {
          pending.delete(controller)
        }
        send({ result: result === undefined ? null : result })
      } catch (error) {
        if (hasId) send({ error: errorFrame(error) })
        else log('warn', `notification ${method} failed: ${String(error?.message ?? error)}`)
      }
    }

    let chain = Promise.resolve()
    socket.on('data', (chunk) => {
      buffer += chunk
      let at
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        chain = chain.then(() => handleLine(line))
      }
      if (buffer.length > 16 * 1024 * 1024) {
        try { socket.destroy() } catch {}
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      closed = true
      connections.delete(conn)
      sockets.delete(socket)
      for (const controller of pending) {
        try { controller.abort() } catch {}
      }
    })
  })

  return {
    server,
    socketPath,
    hooks,
    dispatch,
    fire: callHooks,
    on (event, listener) {
      if (typeof listener !== 'function') throw new TypeError('hook listener must be a function')
      const set = hooks.get(event) ?? new Set()
      hooks.set(event, set)
      set.add(listener)
      return () => {
        set.delete(listener)
        if (set.size === 0) hooks.delete(event)
      }
    },
    async listen () {
      mkdirSync(dirname(socketPath), { recursive: true })
      if (existsSync(socketPath)) {
        let stat = null
        try { stat = lstatSync(socketPath) } catch { stat = null }
        if (stat !== null && !stat.isSocket()) {
          throw new Error(`socket path ${socketPath} exists and is not a socket`)
        }
        const live = await new Promise((resolveProbe) => {
          const probe = connect(socketPath)
          let settled = false
          const done = (value) => {
            if (settled) return
            settled = true
            try { probe.destroy() } catch {}
            resolveProbe(value)
          }
          probe.once('connect', () => done(true))
          probe.once('error', () => done(false))
          const timer = setTimeout(() => done(false), 300)
          timer.unref?.()
        })
        if (live) throw new Error(`socket ${socketPath} is already served by another host`)
        try { rmSync(socketPath, { force: true }) } catch {}
      }
      const previousUmask = process.umask(0o077)
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => reject(error)
          server.once('error', onError)
          server.listen(socketPath, () => {
            server.removeListener('error', onError)
            try { chmodSync(socketPath, 0o600) } catch {}
            log('info', `listening on ${socketPath}`)
            resolve(socketPath)
          })
        })
      } finally {
        process.umask(previousUmask)
      }
    },
    close () {
      return new Promise((resolve) => {
        for (const socket of sockets) {
          try { socket.destroy() } catch {}
        }
        const finish = () => {
          try {
            if (socketPath !== undefined && existsSync(socketPath) && lstatSync(socketPath).isSocket()) {
              rmSync(socketPath, { force: true })
            }
          } catch {}
          resolve()
        }
        try { server.close(() => finish()) } catch { finish() }
      })
    },
  }
}

export function apply (ctx, config = {}) {
  const socketPath = resolveSocketPath(config)
  const logger = (() => {
    try { return typeof ctx.logger === 'function' ? ctx.logger(name) : null } catch { return null }
  })()
  const log = (level, text) => {
    try {
      const writer = logger?.[level] ?? logger?.info
      if (typeof writer === 'function') writer.call(logger, text)
      else if (level === 'error' || level === 'warn') process.stderr.write(`dshcli: ${text}\n`)
    } catch {}
  }

  const server = createSocketServer(ctx, { socketPath, log })

  ctx.effect(() => {
    server.listen().catch((error) => {
      log('error', `cannot listen on ${socketPath}: ${String(error?.message ?? error)}`)
    })
    return () => server.close()
  }, `${name}: socket`)

  const fire = server.fire

  const sessionIdOf = (agent) => agent?.session?.id ?? agent?.id ?? null

  ctx.on('session/created', (session) => {
    fire('session.created', {
      sessionId: session.id,
      cwd: session.header?.cwd ?? null,
      createdAt: session.header?.createdAt ?? null,
      parentSessionId: session.header?.parentSession ?? null,
    })
  })
  ctx.on('session/disposed', (session) => {
    fire('session.disposed', { sessionId: session.id })
  })
  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    fire('agent.created', {
      sessionId: sessionIdOf(agent),
      source: payload?.source ?? null,
      cwd: agent?.session?.header?.cwd ?? null,
    })
  })
  ctx.on('agent/disposed', (payload) => {
    fire('agent.disposed', { sessionId: sessionIdOf(payload?.agent) })
  })
  ctx.on('agent/status', (payload) => {
    fire('agent.status', { sessionId: sessionIdOf(payload?.agent), status: payload?.status ?? null })
  })
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'session/title') {
      fire('session.title', { sessionId: session.id, title: event.data?.title ?? null })
    } else if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      fire('session.message', { sessionId: session.id, time: event.time ?? null, source: event.data?.source ?? null })
    }
  })
  ctx.on('tools/result', (exec, result) => {
    fire('tool.result', {
      sessionId: exec?.agent?.session?.id ?? null,
      name: exec?.name ?? null,
      callId: exec?.callId ?? null,
      isError: result?.isError === true,
      code: result?.error?.info?.code ?? null,
    })
  })

  // Model-facing guidance: the CLI is available from any shell on this host.
  ctx.effect(() => ctx.systemPrompt.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    text: (context) => {
      const sessionId = context?.agent?.session?.id ?? context?.agent?.id ?? null
      return sessionId === null
        ? PROMPT_TEXT
        : `${PROMPT_TEXT}\n\nТекущая сессия: \`${sessionId}\` — её можно указать в командах dshcli (или коротко \`${String(sessionId).replace(/^session-/, '')}\`).`
    },
  }), `${name}: prompt section`)

  const accessForAgent = (agent) => {
    try {
      const service = ctx.permissionPresets
      if (service && agent && typeof service.current === 'function') {
        const preset = service.current(agent.session)
        if (typeof preset === 'string' && preset !== '') return accessForPresetName(preset)
      }
    } catch {}
    return 'full'
  }

  // Shell tools get DSH_ACCESS from the session's permission preset; the CLI and
  // any script it runs forward it to the socket as _meta.dshcli.access.
  ctx.effect(() => ctx.shellEnv.register({
    name: 'dshcli-access',
    variables: {
      DSH_ACCESS: { description: 'Access level for the dshcli CLI/MCP gateway (ro, rw or full), derived from the session permission preset.' },
    },
    resolve: (execution) => {
      const agent = execution?.agent
      if (agent === undefined || agent === null) return {}
      return { DSH_ACCESS: accessForAgent(agent) }
    },
  }), `${name}: shell env`)

  // Model-facing tool: the CLI command set as one native DSH tool.
  ctx.effect(() => {
    const dispose = ctx.tools.register(createCliTool(server.dispatch, { accessForAgent }))
    return () => { try { dispose() } catch {} }
  }, `${name}: tool`)

  // The `dshcli` service: in-process hooks for other plugins.
  ctx.effect(() => ctx.provide('dshcli', {
    version: VERSION,
    socketPath,
    events: EVENTS,
    hooks: {
      on: (event, listener) => server.on(event, listener),
    },
  }), `${name}: service`)
}

export default Object.freeze({ name, inject, apply, Config, VERSION, EVENTS, RpcError, resolveSocketPath, createDispatcher, createSocketServer, createCliTool, CLI_TOOL_NAME, accessForPresetName, normalizeAccessLevel })
