/** Fake host for CLI testing: node test/serve-fake.mjs <socketPath> */
import { apply } from '../index.mjs'

const socketPath = process.argv[2]
if (!socketPath) {
  console.error('usage: serve-fake.mjs <socketPath>')
  process.exit(2)
}

const listeners = new Map()
const fakeAgent = {
  id: 'session-aaa',
  status: 'idle',
  inbox: { nextTurn: [], nextStep: [] },
  injected: [],
  followed: [],
  inject (message) { this.injected.push(message) },
  followup (message) { this.followed.push(message) },
  steer (message) { this.followed.push(message) },
  session: {
    id: 'session-aaa',
    header: { cwd: '/tmp', createdAt: 100 },
    seq: 2,
    snapshotEvents (from = 0, to = Number.MAX_SAFE_INTEGER) {
      return [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 7 } }].filter(event => event.seq >= from && event.seq < to)
    },
  },
}
const items = [
  { sessionId: 'session-aaa', updatedAt: 2, running: false, agentAvailable: true, blank: false, cwd: '/tmp', projections: { asOfSeq: 7, values: { title: 'Alpha' } } },
  { sessionId: 'session-bbb', updatedAt: 1, running: true, agentAvailable: true, blank: false, cwd: '/var/tmp', projections: { asOfSeq: 3, values: { title: 'Beta' } } },
]
const registeredTools = []
let currentPreset = 'danger-full-access'
const shellEnvContributors = []
const archivedIds = new Set()
const workspaceController = {
  async archiveSession (request) {
    if (request.sessionId === 'session-aaa' && request.stopActivity !== true) {
      throw Object.assign(new Error('session session-aaa has running work'), { code: 'workspace/session-active' })
    }
    archivedIds.add(request.sessionId)
    return { archivedSessionIds: [...archivedIds] }
  },
  async unarchiveSession (request) {
    archivedIds.delete(request.sessionId)
    return { archivedSessionIds: [...archivedIds] }
  },
}
const tools = {
  register (definition) {
    registeredTools.push(definition)
    return () => {}
  },
  getAll (scope) {
    const base = [{ name: 'echo', description: 'Echo the text back', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }]
    return scope === fakeAgent ? [...base, { name: 'scoped', description: 'Only with a session', parameters: { type: 'object', properties: {} } }] : base
  },
  get (name, scope) {
    if (name === 'echo') return { name, description: 'Echo the text back.\n\nSecond line of the long description.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, output: { schema: { type: 'object' } } }
    if (name === 'scoped' && scope === fakeAgent) return { name, description: 'Only with a session', parameters: { type: 'object', properties: {} } }
    return undefined
  },
  async execute (input) {
    const call = input.calls[0]
    const registered = registeredTools.find(def => def.name === call.name)
    if (registered) {
      let args = {}
      try { args = JSON.parse(call.arguments || '{}') } catch {}
      try {
        const value = await registered.execute(args, { agent: input.agent, signal: input.signal })
        const content = registered.output.render(args, value)
        return { results: [{ callId: call.id, result: { isError: false, content, value } }], additionalContexts: [], concluded: false }
      } catch (error) {
        return { results: [{ callId: call.id, result: { isError: true, error: { message: String(error?.message ?? error), info: { name: 'Error', code: 'TOOL_ERROR' } }, content: [{ type: 'text', text: String(error?.message ?? error) }] } }], additionalContexts: [], concluded: false }
      }
    }
    if (call.name !== 'echo' && call.name !== 'scoped') {
      return { results: [{ callId: call.id, result: { isError: true, error: { message: `unknown tool "${call.name}"`, info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' } }, content: [{ type: 'text', text: `unknown tool "${call.name}"` }] } }], additionalContexts: [], concluded: false }
    }
    const args = JSON.parse(call.arguments || '{}')
    if (args.text === 'fail') {
      return { results: [{ callId: call.id, result: { isError: true, error: { message: 'boom', info: { name: 'EchoError', code: 'ECHO_FAIL' } }, content: [{ type: 'text', text: 'Error: boom' }] } }], additionalContexts: [], concluded: false }
    }
    return { results: [{ callId: call.id, result: { isError: false, content: [{ type: 'text', text: 'echo:' + call.arguments }], value: { ok: true }, meta: { agent: input.agent?.id ?? null } } }], additionalContexts: [], concluded: false }
  },
}
const sessionController = {
  async list () { return { items } },
  async resolveAgent (id) {
    if (id === 'session-aaa') return { agent: fakeAgent }
    return { error: { code: 'session/not-found', message: `no agent for ${id}` } }
  },
  async create (request) {
    const id = 'session-new-1'
    items.push({ sessionId: id, updatedAt: 3, running: false, agentAvailable: false, blank: true, cwd: request.cwd ?? '/default', projections: { asOfSeq: 0, values: { title: null } } })
    return { sessionId: id, agentPreset: request.agentPreset }
  },
  async rename (request) { const item = items.find(i => i.sessionId === request.sessionId); if (item) item.projections.values.title = request.title; return { title: request.title, seq: 12 } },
  async prompt (request) {
    fakeAgent.inbox.nextTurn.push({ id: 'msg-' + request.requestId, source: { rpcId: request.requestId } })
    return { accepted: true }
  },
  async cancel () { return { accepted: true } },
  async search (request) { return { items: [{ sessionId: 'session-aaa', snippet: 'hit ' + request.query }], hasMore: false } },
  async page (request) {
    const events = [
      { type: 'session/title', seq: 0, time: 1000, data: { title: 'Alpha' } },
      { type: 'user/message', seq: 1, time: 1001, data: { content: [{ type: 'text', text: 'посмотри картинку' }, { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 8, width: 2, height: 2, name: 'pic.png' } }] } },
      { type: 'assistant/message', seq: 2, time: 1002, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'думаю' }, { type: 'text', text: 'ок' }] } } },
      { type: 'tool/call', seq: 3, time: 1003, data: { name: 'bash', arguments: '{"command":"ls"}' } },
      { type: 'tool/result', seq: 4, time: 1004, data: { message: { role: 'tool', content: [{ type: 'text', text: 'out' }] } } },
      { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: 'completed' } },
    ]
    const cursor = request.throughSeq === undefined ? 5 : request.throughSeq
    const end = request.beforeSeq === undefined ? cursor + 1 : Math.min(request.beforeSeq, cursor + 1)
    const start = end > 3 ? 3 : 0
    const records = events.filter(e => e.seq >= start && e.seq < end).map(event => ({ type: 'event', event }))
    return { cursor, hasMore: start > 0, records }
  },
  async attachment (request) {
    if (request.attachment?.attachmentId === 'att-1') return { attachment: request.attachment, data: Buffer.from('PNGDATA1').toString('base64') }
    return { attachment: request.attachment, data: null }
  },
}

const systemPrompt = {
  async assemble (context) {
    return {
      sections: [
        { name: 'harness:identity', order: -1000, text: 'You are an AI agent powered by DeepSeek Harness.' },
        { name: 'dshcli', order: 5200, text: `## CLI dshcli\n\ncli for ${context?.agent?.id ?? 'global'}` },
      ],
      contexts: [{ name: 'working-directory:current', text: 'Current working directory: "/tmp".' }],
      variables: {},
      tools: [{ name: 'echo' }, { name: 'scoped' }],
    }
  },
  section (section) { return () => {} },
}

const ctx = {
  logger: () => ({ info: () => {}, warn: (...a) => console.error('WARN', ...a), error: (...a) => console.error('ERR', ...a) }),
  effect (fn) { return fn() },
  on (event, cb) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(cb); return () => {} },
  emit (event, data) { for (const cb of listeners.get(event) ?? []) cb(data) },
  provide () { return () => {} },
  systemPrompt,
  workspaceController,
  workspaceRegistry: { get archivedSessionIds () { return [...archivedIds] } },
  permissionPresets: { current: () => currentPreset },
  shellEnv: { register (contributor) { shellEnvContributors.push(contributor); return () => {} } },
  tools,
  sessionController,
  agents: { get: (id) => (id === 'session-aaa' ? fakeAgent : undefined) },
  sessions: { get: () => undefined, flush: async () => true },
}

apply(ctx, { socketPath })

// Demo host activity for `dshcli watch`: a session is created after a delay,
// and the title changes after another one.
let tick = 0
const eventsTimer = setInterval(() => {
  tick += 1
  for (const cb of listeners.get('session/created') ?? []) cb({ id: 'session-ccc', header: { cwd: '/x', createdAt: 42 } })
  for (const cb of listeners.get('session/event') ?? []) cb({ id: 'session-aaa' }, { type: 'session/title', data: { title: `Renamed ${tick}` }, time: 1 })
}, 1200)
eventsTimer.unref?.()
const lifetime = Number(process.env.FAKE_LIFETIME_MS ?? 3000)
setTimeout(() => process.exit(0), lifetime)
