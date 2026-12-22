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

export const VERSION = '0.2.2'

/** Services the dispatcher touches; every one must be declared here. */
export const inject = {
  tools: null,
  agents: null,
  sessionController: null,
  attachments: null,
  sessions: null,
  systemPrompt: null,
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
- \`dshcli session cancel <sess>\`, \`dshcli session rename <sess> "заголовок"\`,
  \`dshcli session new "заголовок" [--cwd DIR]\`;
- \`dshcli cat <sess> [--attachments DIR] [--reasoning] [--all]\` — весь лог сессии;
- \`dshcli tools list [--session <sess>]\`, \`dshcli tools show <имя>\`,
  \`dshcli tools call <имя> [--session <sess>]\` (аргументы JSON/YAML со stdin
  или аргумента) — прямой вызов инструмента вне хода модели;
- \`dshcli watch [событие...]\` — поток хуков (session.created, agent.status,
  session.title, session.message, tool.result и др.);
- \`dshcli rpc <метод> [params]\`, \`dshcli help [команда]\`.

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

  function enrich (item) {
    return { ...item, title: titleOf(item), state: stateOf(item) }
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

  const METHODS = {
    async ping () {
      return { name, version: VERSION, pid: process.pid, socket: options.socketPath ?? null }
    },

    async 'session.list' (params = {}) {
      const items = await summaryItems()
      return { items: items.map(enrich) }
    },

    async 'session.show' (params) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const items = await summaryItems()
      const item = items.find(row => row.sessionId === sessionId)
      if (!item) throw new RpcError('session-not-found', `no such session: ${sessionId}`)
      return { item: enrich(item) }
    },

    async 'session.create' (params = {}) {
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

    async 'session.rename' (params = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const title = typeof params.title === 'string' ? params.title.trim() : ''
      if (title === '') throw new RpcError('bad-request', 'title is required')
      const value = await ctx.sessionController.rename({ sessionId, title })
      return { sessionId, title: value?.title ?? title, seq: value?.seq ?? null }
    },

    async 'session.message' (params = {}) {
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

    async 'session.note' (params = {}) {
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

    async 'session.cancel' (params = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const value = await ctx.sessionController.cancel({ sessionId })
      return { sessionId, cancelled: value?.accepted === true, accepted: value?.accepted === true }
    },

    async 'session.search' (params = {}) {
      const query = typeof params.query === 'string' ? params.query : ''
      if (query.trim() === '') throw new RpcError('bad-request', 'query is required')
      const value = await ctx.sessionController.search({ query }, new AbortController().signal)
      return { items: value?.items ?? [], hasMore: value?.hasMore === true }
    },

    async 'prompt.get' (params = {}, context = {}) {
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

    async 'session.page' (params = {}, context = {}) {
      const sessionId = await resolveSessionId(params.sessionId ?? params.session)
      const request = { address: { kind: 'session', sessionId } }
      for (const key of ['throughSeq', 'beforeSeq', 'maxMessages']) {
        if (params[key] !== undefined && params[key] !== null) request[key] = params[key]
      }
      if (request.maxMessages === undefined) request.maxMessages = 50
      const signal = context.signal ?? new AbortController().signal
      return await ctx.sessionController.page(request, signal)
    },

    async 'session.attachment' (params = {}) {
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

    async 'tool.list' (params = {}) {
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

    async 'tool.describe' (params = {}) {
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

    async 'tool.call' (params = {}, context = {}) {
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

  return async function handle (method, params, context = {}) {
    if (typeof method !== 'string' || method === '') throw new RpcError('bad-request', 'method is required')
    if (method === 'methods') {
      const names = ['methods', 'subscribe', 'session.prompt', ...Object.keys(METHODS)]
      return { methods: [...new Set(names)], events: EVENTS }
    }
    const resolvedMethod = method === 'session.prompt' ? 'session.message' : method
    const handler = METHODS[resolvedMethod]
    if (handler === undefined) throw new RpcError('unknown-method', `unknown method: ${method}`)
    return handler(params ?? {}, context)
  }
}

/** One live socket connection: line framing, requests, and event subscriptions. */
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
    for (const conn of connections) {
      if (conn.interests.size === 0) continue
      if (!conn.interests.has('*') && !conn.interests.has(event)) continue
      conn.send({ event, data })
    }
  }

  const dispatch = createDispatcher(ctx, { fire: callHooks, socketPath })

  const server = createServer((socket) => {
    socket.setEncoding('utf8')
    let buffer = ''
    const interests = new Set()
    const pending = new Set()
    let closed = false
    const conn = {
      interests,
      send (frame) {
        if (closed) return
        try {
          socket.write(JSON.stringify(frame) + '\n')
        } catch {}
      },
    }
    connections.add(conn)
    sockets.add(socket)

    async function handleLine (line) {
      const trimmed = line.trim()
      if (trimmed === '') return
      let request
      try {
        request = JSON.parse(trimmed)
      } catch {
        conn.send({ ok: false, error: { code: 'bad-request', message: 'request line is not JSON' } })
        return
      }
      const id = request?.id
      const respond = (frame) => conn.send(id === undefined ? frame : { id, ...frame })
      try {
        if (request?.method === 'subscribe') {
          const wanted = Array.isArray(request?.params?.events) && request.params.events.length > 0
            ? request.params.events
            : ['*']
          for (const event of wanted) {
            if (event !== '*' && !EVENTS.includes(event)) {
              throw new RpcError('bad-request', `unknown event ${JSON.stringify(event)}; known: ${EVENTS.join(', ')}`)
            }
          }
          for (const event of wanted) interests.add(event)
          respond({ ok: true, result: { subscribed: wanted } })
          return
        }
        const controller = new AbortController()
        pending.add(controller)
        let result
        try {
          result = await dispatch(request?.method, request?.params ?? {}, {
            signal: controller.signal,
            subscribe (events) { for (const event of events) interests.add(event) },
          })
        } finally {
          pending.delete(controller)
        }
        respond({ ok: true, result: result === undefined ? null : result })
      } catch (error) {
        const code = error instanceof RpcError
          ? error.code
          : (typeof error?.code === 'string' && error.code !== '' ? error.code : 'internal')
        const message = String(error?.message ?? error)
        respond({ ok: false, error: { code, message } })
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
    /** Fire one hook event to in-process hooks, cordis listeners and socket subscribers. */
    fire: callHooks,
    /** In-process hook registration: returns a disposer. */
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

export default Object.freeze({ name, inject, apply, Config, VERSION, EVENTS, RpcError, resolveSocketPath, createDispatcher, createSocketServer })
