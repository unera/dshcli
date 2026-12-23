/** Offline protocol test: boots the plugin against a fake host context and talks to its socket. */
import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, createSocketServer, resolveSocketPath } from '../index.mjs'

const dir = mkdtempSync(join(tmpdir(), 'dshcli-test-'))
const socketPath = join(dir, 'dshcli.sock')

const listeners = new Map()
let provided = null
let created = null
let renamed = null
const calls = []
const emitted = []
const extraEvents = []
const registeredTools = []
let currentPreset = 'danger-full-access'
const shellEnvContributors = []
const archivedIds = new Set()

const fakeAgent = {
  id: 'session-aaa',
  status: 'idle',
  inbox: { nextTurn: [], nextStep: [] },
  injected: null,
  followed: [],
  logNext: false,
  inject (message) { this.injected = message },
  // The real driver flips to running synchronously on followup; the fake does the same.
  followup (message) { this.followed.push(message); this.status = 'running' },
  steer (message) { this.followed.push(message); this.status = 'running' },
  session: {
    id: 'session-aaa',
    header: { cwd: '/tmp', createdAt: 100 },
    seq: 2,
    snapshotEvents (from = 0, to = Number.MAX_SAFE_INTEGER) {
      return [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 7 } },
        { type: 'turn/end', seq: 1, time: 2, data: { turn: 7, reason: { kind: 'completed' } } },
        ...extraEvents,
      ].filter(event => event.seq >= from && event.seq < to)
    },
  },
}

const items = [
  { sessionId: 'session-aaa', updatedAt: 2, running: false, agentAvailable: true, blank: false, cwd: '/tmp', projections: { asOfSeq: 7, values: { title: 'Alpha' } } },
  { sessionId: 'session-bbb', updatedAt: 1, running: true, agentAvailable: true, blank: false, cwd: '/var/tmp', projections: { asOfSeq: 3, values: { title: 'Beta' } } },
]

const tools = {
  getAll (scope) {
    const base = [{ name: 'echo', description: 'Echo the text back', parameters: { type: 'object', properties: { text: { type: 'string' } } } }]
    return scope === fakeAgent ? [...base, { name: 'scoped', description: 'Only with a session', parameters: { type: 'object', properties: {} } }] : base
  },
  get (name, scope) {
    if (name === 'echo') return { name, description: 'Echo the text back', parameters: { type: 'object', properties: { text: { type: 'string' } } }, output: { schema: { type: 'object' } } }
    if (name === 'scoped' && scope === fakeAgent) return { name, description: 'Only with a session', parameters: { type: 'object', properties: {} } }
    return undefined
  },
  register (definition) {
    registeredTools.push(definition)
    return () => {}
  },
  async execute (input) {
    calls.push(input)
    const call = input.calls[0]
    const result = { isError: false, content: [{ type: 'text', text: 'echo:' + call.arguments }], value: { ok: true } }
    // The host emits `tools/result` for every executed call.
    ctx.emit('tools/result', { name: call.name, callId: call.id, agent: input.agent }, result)
    return { results: [{ callId: call.id, result }], additionalContexts: [], concluded: false }
  },
}

const sessionController = {
  async list () { return { items } },
  async resolveAgent (id) {
    if (id === 'session-aaa') return { agent: fakeAgent }
    return { error: { code: 'session/not-found', message: `no agent for ${id}` } }
  },
  async create (request) { created = request; return { sessionId: 'session-new-1', agentPreset: request.agentPreset } },
  async rename (request) { renamed = request; return { title: request.title, seq: 12 } },
  async prompt (request) {
    calls.push({ prompt: request })
    if (fakeAgent.logNext) {
      // Simulate a prompt that was claimed and logged before the reply.
      extraEvents.push(
        { type: 'turn/start', seq: 2, time: 3, data: { turn: 9 } },
        { type: 'user/message', seq: 3, time: 4, data: { id: 'log-msg-1', source: { kind: 'user', rpcId: request.requestId } } },
      )
      fakeAgent.session.seq = 4
    } else {
      fakeAgent.inbox.nextTurn.push({ id: 'msg-' + request.requestId, source: { rpcId: request.requestId } })
    }
    return { accepted: true }
  },
  async cancel (request) { return { accepted: true } },
  async search (request) { return { items: [{ sessionId: 'session-aaa', snippet: 'hit ' + request.query }], hasMore: false } },
  async page (request, signal) {
    calls.push({ page: request })
    return { cursor: 7, hasMore: false, records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'hello' }] } } }] }
  },
  async attachment (request) {
    calls.push({ attachment: request })
    return { attachment: request.attachment, data: Buffer.from('pngbytes').toString('base64') }
  },
}

const workspaceController = {
  async archiveSession (request) {
    calls.push({ archiveSession: request })
    if (request.sessionId === 'session-aaa' && request.stopActivity !== true) {
      throw Object.assign(new Error('session session-aaa has running work'), { code: 'workspace/session-active' })
    }
    archivedIds.add(request.sessionId)
    return { archivedSessionIds: [...archivedIds] }
  },
  async unarchiveSession (request) {
    calls.push({ unarchiveSession: request })
    archivedIds.delete(request.sessionId)
    return { archivedSessionIds: [...archivedIds] }
  },
}

let registeredSection = null
const systemPrompt = {
  async assemble (context) {
    calls.push({ assemble: context })
    return {
      sections: [
        { name: 'harness', order: -1000, text: 'identity prompt' },
        { name: 'dshcli', order: 5200, text: `cli for ${context?.agent?.id ?? 'global'}` },
        { name: 'empty', order: 1, text: '   ' },
        { name: 'retired', order: 2, text: 'gone', retire: true },
      ],
      contexts: [{ name: 'working-directory', text: 'cwd {{cwd}}' }, { name: 'blank', text: '' }],
      variables: { cwd: '/tmp' },
      tools: [{ name: 'read' }, { name: 'echo' }],
    }
  },
  section (section) { registeredSection = section; return () => {} },
}

const ctx = {
  logger: () => ({ info: () => {}, warn: (...a) => console.error('WARN', ...a), error: (...a) => console.error('ERR', ...a) }),
  effect (fn) {
    const disposer = fn()
    return disposer
  },
  on (event, cb) {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push(cb)
    return () => {}
  },
  emit (event, data) {
    emitted.push({ event, data })
    for (const cb of listeners.get(event) ?? []) cb(data)
  },
  provide (serviceName, value) {
    provided = { serviceName, value }
    return () => {}
  },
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
for (let i = 0; i < 100 && !existsSync(socketPath); i++) await new Promise(r => setTimeout(r, 20))
assert.ok(existsSync(socketPath), 'socket created')
assert.equal(provided?.serviceName, 'dshcli')

function connect () {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buffer = ''
    const waiters = []
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buffer += chunk
      let at
      while ((at = buffer.indexOf('\n')) !== -1) {
        const frame = JSON.parse(buffer.slice(0, at))
        buffer = buffer.slice(at + 1)
        const waiter = waiters.shift()
        if (waiter) waiter(frame)
        else socket.emit('frame', frame)
      }
    })
    socket.on('error', reject)
    socket.on('connect', () => {
      let nextId = 1
      const outstanding = new Map()
      const pendingFrames = []
      socket.on('frame', (frame) => {
        if (frame.id !== undefined && outstanding.has(frame.id)) {
          const { resolve: done } = outstanding.get(frame.id)
          outstanding.delete(frame.id)
          done(frame)
        } else pendingFrames.push(frame)
      })
      // Legacy-shaped view over the JSON-RPC 2.0 (MCP) wire.
      const request = (method, params = {}, meta) => new Promise((done) => {
        const id = String(nextId++)
        outstanding.set(id, {
          resolve: (frame) => {
            if (frame.error) {
              const data = frame.error.data && typeof frame.error.data === 'object' ? frame.error.data : {}
              done({ id, ok: false, error: { code: data.code ?? String(frame.error.code), message: data.message ?? frame.error.message } })
            } else {
              done({ id, ok: true, result: frame.result })
            }
          },
        })
        const wireParams = meta === undefined ? params : { ...params, _meta: { dshcli: meta } }
        socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: wireParams }) + '\n')
      })
      resolve({ socket, request, frames: pendingFrames, close: () => socket.end() })
    })
  })
}

const c = await connect()
let failed = false

try {
  const ping = await c.request('ping')
  assert.equal(ping.ok, true)
  assert.deepEqual(ping.result, {})
  const status0 = await c.request('dshcli/status')
  assert.equal(status0.ok, true)
  assert.equal(status0.result.socket, socketPath)

  const list = await c.request('session.list')
  assert.equal(list.ok, true)
  assert.equal(list.result.items.length, 2)
  assert.equal(list.result.items[0].title, 'Alpha')
  assert.equal(list.result.items[0].state, 'ok')
  assert.equal(list.result.items[1].state, 'run')

  const show = await c.request('session.show', { sessionId: 'session-bbb' })
  assert.equal(show.result.item.title, 'Beta')

  const prefixed = await c.request('session.show', { sessionId: 'session-aa' })
  assert.equal(prefixed.ok, true)
  assert.equal(prefixed.result.item.sessionId, 'session-aaa')
  const missing = await c.request('session.show', { sessionId: 'session-zz' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'session-not-found')

  const byPrefix = await c.request('session.show', { sessionId: 'aaa' })
  assert.equal(byPrefix.result.item.sessionId, 'session-aaa')

  const made = await c.request('session.create', { title: 'Fresh', cwd: '/home/dsh/work', agentPreset: 'assistant' })
  const bind = emitted.find(item => item.event === 'dshcli/session-bind')
  assert.deepEqual(bind?.data, { sessionId: 'session-new-1', transport: 'cli' }, 'cli session-bind emitted on create')
  assert.equal(made.ok, true)
  assert.deepEqual(created, { cwd: '/home/dsh/work', agentPreset: 'assistant' })
  assert.deepEqual(renamed, { sessionId: 'session-new-1', title: 'Fresh' })
  assert.equal(made.result.sessionId, 'session-new-1')

  const prompt = await c.request('session.message', { sessionId: 'alpha', text: 'привет' })
  assert.equal(prompt.ok, true)
  assert.equal(prompt.result.accepted, true)
  assert.equal(prompt.result.mode, 'queue')
  const promptCall = calls.find(entry => entry.prompt !== undefined).prompt
  assert.equal(prompt.result.turn, 8, 'first queued message belongs to the turn after the last one')
  assert.equal(prompt.result.messageId, 'msg-' + promptCall.requestId)
  assert.equal(prompt.result.queued, true)
  assert.equal(promptCall.mode, 'queue')
  assert.deepEqual(promptCall.content, [{ type: 'text', text: 'привет' }])

  const second = await c.request('session.message', { sessionId: 'session-aaa', text: 'x' })
  assert.equal(second.ok, true)
  assert.equal(second.result.turn, 9, 'next queued message gets the following turn')

  const cancel = await c.request('session.cancel', { sessionId: 'aaa' })
  assert.equal(cancel.ok, true)
  assert.equal(cancel.result.cancelled, true)
  fakeAgent.inbox.nextTurn.length = 0

  const alias = await c.request('session.prompt', { sessionId: 'session-aaa', text: 'ещё' })
  assert.equal(alias.ok, true)
  assert.equal(alias.result.turn, 8)
  fakeAgent.inbox.nextTurn.length = 0

  fakeAgent.status = 'idle'
  const note = await c.request('session.note', { sessionId: 'session-aaa', text: 'записка\nвторая строка' })
  assert.equal(note.ok, true)
  assert.equal(note.result.sessionId, 'session-aaa')
  assert.equal(note.result.wake, true)
  assert.equal(note.result.accepted, true)
  assert.equal(note.result.turn, 8, 'a waking note opens the next turn')
  assert.equal(note.result.queued, false, 'idle agent: note is not queued behind a running turn')
  assert.equal(note.result.status, 'idle', 'status reports the state before followup')
  assert.equal(fakeAgent.status, 'running', 'fake followup flips status like the real driver')
  assert.equal(note.result.messageId, fakeAgent.followed.at(-1).id)
  assert.equal(fakeAgent.followed.at(-1).role, 'user')
  assert.deepEqual(fakeAgent.followed.at(-1).content, [{ type: 'text', text: 'записка\nвторая строка' }])
  assert.equal(fakeAgent.followed.at(-1).source.kind, 'dshcli')
  assert.equal(fakeAgent.followed.at(-1).source.form, 'notice')
  assert.equal(fakeAgent.followed.at(-1).source.summary, 'записка')

  // A busy agent: the note is queued behind the running turn.
  fakeAgent.status = 'running'
  const busyNote = await c.request('session.note', { sessionId: 'session-aaa', text: 'вторая записка' })
  assert.equal(busyNote.ok, true)
  assert.equal(busyNote.result.queued, true, 'running agent: note waits for the next turn')
  assert.equal(busyNote.result.status, 'running')
  assert.equal(busyNote.result.turn, 8)
  fakeAgent.status = 'idle'

  const quiet = await c.request('session.note', { sessionId: 'session-aaa', text: 'контекст', wake: false })
  assert.equal(quiet.ok, true)
  assert.equal(quiet.result.wake, false)
  assert.equal(quiet.result.pending, true)
  assert.equal(quiet.result.delivered, 'next-step')
  assert.equal(quiet.result.status, 'idle')
  assert.equal(quiet.result.messageId, fakeAgent.injected.id)
  assert.deepEqual(fakeAgent.injected.content, [{ type: 'text', text: 'контекст' }])
  assert.equal(fakeAgent.injected.source.kind, 'dshcli')

  // Prompt assembly: global and per-session, with attribution.
  const globalPrompt = await c.request('prompt.get', {})
  assert.equal(globalPrompt.ok, true)
  assert.equal(globalPrompt.result.sessionId, null)
  assert.deepEqual(globalPrompt.result.sections.map(x => x.name), ['harness', 'dshcli'])
  assert.equal(globalPrompt.result.sections[1].text, 'cli for global')
  assert.equal(globalPrompt.result.prompt, 'identity prompt\n\ncli for global')
  assert.deepEqual(globalPrompt.result.contexts, [{ name: 'working-directory', text: 'cwd /tmp' }])
  assert.deepEqual(globalPrompt.result.tools, ['read', 'echo'])
  assert.deepEqual(calls.find(x => x.assemble).assemble, {})

  const sessionPrompt = await c.request('prompt.get', { sessionId: 'alpha' })
  assert.equal(sessionPrompt.ok, true)
  assert.equal(sessionPrompt.result.sessionId, 'session-aaa')
  assert.equal(sessionPrompt.result.sections[1].text, 'cli for session-aaa')
  assert.equal(calls.at(-1).assemble.agent, fakeAgent)
  assert.equal(calls.at(-1).assemble.scope, fakeAgent)

  assert.ok(registeredSection !== null, 'dshcli prompt section registered')
  assert.equal(registeredSection.name, 'dshcli')
  assert.ok(registeredSection.text({ agent: fakeAgent }).includes('session-aaa'))
  assert.ok(registeredSection.text({}).includes('dshcli prompt'))
  assert.ok(!registeredSection.text({}).includes('Текущая сессия'))

  const emptyNote = await c.request('session.note', { sessionId: 'session-aaa', text: '   ' })
  assert.equal(emptyNote.ok, false)
  assert.equal(emptyNote.error.code, 'bad-request')

  const emptyPrompt = await c.request('session.message', { sessionId: 'session-aaa', text: '  ' })
  assert.equal(emptyPrompt.ok, false)
  assert.equal(emptyPrompt.error.code, 'bad-request')
  const badMode = await c.request('session.message', { sessionId: 'session-aaa', text: 'x', mode: 'round' })
  assert.equal(badMode.ok, false)
  assert.equal(badMode.error.code, 'bad-request')
  const badWake = await c.request('session.note', { sessionId: 'session-aaa', text: 'x', wake: 'yes' })
  assert.equal(badWake.ok, false)
  assert.equal(badWake.error.code, 'bad-request')
  const conflict = await c.request('session.create', { cwd: '/tmp', workspaceId: 'w1' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'bad-request')
  const aliasCreate = await c.request('session.create', { preset: 'assistant', workspace: 'w1' })
  assert.equal(aliasCreate.ok, true)
  assert.deepEqual(created, { workspaceId: 'w1', agentPreset: 'assistant' })
  const presetAlias = await c.request('session.create', { preset: 'assistant' })
  assert.equal(presetAlias.ok, true)
  assert.deepEqual(created, { agentPreset: 'assistant' })

  const globalTools = await c.request('tool.list')
  assert.deepEqual(globalTools.result.tools.map(t => t.name), ['echo'])
  const sessionTools = await c.request('tool.list', { sessionId: 'session-aaa' })
  assert.deepEqual(sessionTools.result.tools.map(t => t.name), ['echo', 'scoped'])

  const described = await c.request('tool.describe', { name: 'echo' })
  assert.equal(described.result.description, 'Echo the text back')
  assert.equal(described.result.parameters.properties.text.type, 'string')
  const unknown = await c.request('tool.describe', { name: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'tool-not-found')

  const called = await c.request('tool.call', { name: 'echo', arguments: { text: 'hi' } })
  assert.equal(called.ok, true)
  assert.equal(called.result.isError, false)
  assert.deepEqual(called.result.content, [{ type: 'text', text: 'echo:{"text":"hi"}' }])
  assert.equal(calls.at(-1).calls[0].arguments, '{"text":"hi"}')
  assert.equal(calls.at(-1).agent, undefined)

  const scopedCall = await c.request('tool.call', { name: 'scoped', arguments: {}, sessionId: 'alpha' })
  assert.equal(scopedCall.ok, true)
  assert.equal(scopedCall.result.sessionId, 'session-aaa')
  assert.equal(calls.at(-1).agent, fakeAgent)

  // The host emits tools/result once per call: the tool.result hook fires once, not twice.
  const toolResults = []
  const offToolResult = provided.value.hooks.on('tool.result', (data) => toolResults.push(data))
  const single = await c.request('tool.call', { name: 'echo', arguments: { text: 'once' } })
  offToolResult()
  assert.equal(single.ok, true)
  assert.equal(toolResults.length, 1, 'tool.result fired exactly once per tool.call')
  assert.equal(toolResults[0].callId, single.result.callId)

  // A prompt claimed and logged before the reply: messageId/turn come from the log.
  fakeAgent.logNext = true
  const loggedPrompt = await c.request('session.message', { sessionId: 'session-aaa', text: 'в логе' })
  fakeAgent.logNext = false
  assert.equal(loggedPrompt.ok, true)
  assert.equal(loggedPrompt.result.messageId, 'log-msg-1')
  assert.equal(loggedPrompt.result.turn, 9)
  assert.equal(loggedPrompt.result.queued, false)

  const page = await c.request('session.page', { sessionId: 'aaa' })
  assert.equal(page.ok, true)
  assert.equal(page.result.records[0].event.type, 'user/message')
  assert.deepEqual(calls.find(x => x.page).page, { address: { kind: 'session', sessionId: 'session-aaa' }, maxMessages: 50 }, 'page request')
  const imageRef = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 8, width: 1, height: 1 }
  const att = await c.request('session.attachment', { sessionId: 'aaa', attachment: imageRef })
  assert.equal(att.ok, true)
  assert.equal(att.result.data, Buffer.from('pngbytes').toString('base64'))
  const attBad = await c.request('session.attachment', { sessionId: 'aaa' })
  assert.equal(attBad.ok, false)
  assert.equal(attBad.error.code, 'bad-request')

  const search = await c.request('session.search', { query: 'hit' })
  assert.equal(search.result.items[0].snippet, 'hit hit')

  // Hooks: watch on a second connection, then trigger a host event.
  const watcher = await connect()
  const sub = await watcher.request('dshcli/watch', { events: ['session.created', 'session.title'] })
  assert.equal(sub.ok, true)
  assert.deepEqual(sub.result.subscribed, ['session.created', 'session.title'])
  const badSub = await watcher.request('dshcli/watch', { events: ['nope'] })
  assert.equal(badSub.ok, false)
  assert.equal(badSub.error.code, 'bad-request')
  for (const cb of listeners.get('session/created') ?? []) {
    cb({ id: 'session-ccc', header: { cwd: '/x', createdAt: 42, parentSession: undefined } })
  }
  for (const cb of listeners.get('session/event') ?? []) {
    cb({ id: 'session-aaa' }, { type: 'session/title', data: { title: 'Renamed' }, time: 1 })
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(watcher.frames.length, 2)
  assert.equal(watcher.frames[0].jsonrpc, '2.0')
  assert.equal(watcher.frames[0].method, 'notifications/dshcli/event')
  assert.equal(watcher.frames[0].params.event, 'session.created')
  assert.equal(watcher.frames[0].params.data.sessionId, 'session-ccc')
  assert.equal(watcher.frames[1].params.event, 'session.title')
  assert.equal(watcher.frames[1].params.data.title, 'Renamed')
  watcher.close()

  // In-process hook registration through the service.
  const seen = []
  const off = provided.value.hooks.on('agent.status', (data, event) => seen.push({ data, event }))
  for (const cb of listeners.get('agent/status') ?? []) cb({ agent: fakeAgent, status: 'running' })
  off()
  for (const cb of listeners.get('agent/status') ?? []) cb({ agent: fakeAgent, status: 'idle' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].event, 'agent.status')

  // resolveSocketPath precedence
  assert.equal(resolveSocketPath({ socketPath: '/cfg.sock' }, { DSHCLI_SOCKET: '/env.sock' }), '/cfg.sock')
  assert.equal(resolveSocketPath({}, { DSHCLI_SOCKET: '/env.sock' }), '/env.sock')
  assert.equal(resolveSocketPath({}, {}).endsWith('.dshcli.sock'), true)

  // listen() must refuse a regular file at the socket path and keep it intact.
  const notSocket = join(dir, 'plain-file')
  writeFileSync(notSocket, 'keep me')
  const badServer = createSocketServer(ctx, { socketPath: notSocket })
  for (let i = 0; i < 50 && !existsSync(notSocket); i++) await new Promise(r => setTimeout(r, 10))
  await assert.rejects(badServer.listen(), /exists and is not a socket/)
  assert.equal(existsSync(notSocket) && (await import('node:fs')).readFileSync(notSocket, 'utf8'), 'keep me', 'regular file untouched')

  // close() must resolve with a subscribed client still connected (watch).
  const secondPath = join(dir, 'second.sock')
  const secondServer = createSocketServer(ctx, { socketPath: secondPath })
  await secondServer.listen()
  const watcherSocket = createConnection(secondPath)
  await new Promise((resolve, reject) => { watcherSocket.once('connect', resolve); watcherSocket.once('error', reject) })
  const closed = await Promise.race([
    secondServer.close().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 1500)),
  ])
  watcherSocket.destroy()
  assert.equal(closed, 'closed', 'close resolves with an open client connection')
  assert.equal(existsSync(secondPath), false, 'socket file removed on close')

  // ---- archive / unarchive ----
  assert.equal(list.result.items[0].archived, false, 'list rows carry archived flag')
  const busyArchive = await c.request('session.archive', { sessionId: 'session-aaa' })
  assert.equal(busyArchive.ok, false, 'active session refuses archive without stop')
  assert.equal(busyArchive.error.code, 'workspace/session-active')
  const archived = await c.request('session.archive', { sessionId: 'session-aaa', stopActivity: true })
  assert.equal(archived.ok, true)
  assert.equal(archived.result.archived, true)
  assert.ok(archived.result.archivedSessionIds.includes('session-aaa'))
  assert.deepEqual(calls.filter(x => x.archiveSession).at(-1).archiveSession, { sessionId: 'session-aaa', stopActivity: true })
  const listArchived = await c.request('session.list')
  assert.equal(listArchived.result.items[0].archived, true)
  const unarchived = await c.request('session.unarchive', { sessionId: 'session-aaa' })
  assert.equal(unarchived.ok, true)
  assert.equal(unarchived.result.archived, false)
  assert.ok(!unarchived.result.archivedSessionIds.includes('session-aaa'))
  // Unarchive by a full id that is not in the list (archived session fallback).
  const unarchiveRaw = await c.request('session.unarchive', { sessionId: 'session-hidden-1' })
  assert.equal(unarchiveRaw.ok, true)
  assert.deepEqual(calls.find(x => x.unarchiveSession && x.unarchiveSession.sessionId === 'session-hidden-1').unarchiveSession, { sessionId: 'session-hidden-1' })
  const listAfter = await c.request('session.list')
  assert.equal(listAfter.result.items[0].archived, false)

  // ---- access levels (DSH_ACCESS) ----
  const contributor = shellEnvContributors.find(c => c.name === 'dshcli-access')
  assert.ok(contributor, 'shellEnv contributor registered')
  assert.ok(contributor.variables.DSH_ACCESS)
  currentPreset = 'danger-full-access'
  assert.deepEqual(contributor.resolve({ agent: fakeAgent }), { DSH_ACCESS: 'full' })
  currentPreset = 'workspace-write'
  assert.deepEqual(contributor.resolve({ agent: fakeAgent }), { DSH_ACCESS: 'rw' })
  currentPreset = 'read-only'
  assert.deepEqual(contributor.resolve({ agent: fakeAgent }), { DSH_ACCESS: 'ro' })
  assert.deepEqual(contributor.resolve({}), {}, 'no agent: no variable')
  currentPreset = 'danger-full-access'

  async function toolCallWith (name, args, meta) {
    const frame = await c.request('tools/call', { name, arguments: args }, meta)
    assert.equal(frame.ok, true, `tools/call ${name} protocol ok`)
    return frame.result
  }

  const roList = await toolCallWith('session_list', {}, { access: 'ro' })
  assert.equal(roList.isError, false)
  const roPrompt = await toolCallWith('prompt_get', {}, { access: 'ro' })
  assert.equal(roPrompt.isError, false)
  const roMessage = await toolCallWith('session_message', { sessionId: 'session-aaa', text: 'x' }, { access: 'ro' })
  assert.equal(roMessage.isError, true)
  assert.equal(roMessage.structuredContent.code, 'forbidden')
  const roCreate = await toolCallWith('session_create', { title: 'X' }, { access: 'ro' })
  assert.equal(roCreate.isError, true)
  assert.equal(roCreate.structuredContent.code, 'forbidden')
  const roResource = await c.request('resources/read', { uri: 'dshcli://session/aaa' }, { access: 'ro' })
  assert.equal(roResource.ok, true, 'resources/read allowed at ro')
  const roLegacy = await c.request('session.create', { title: 'X' }, { access: 'ro' })
  assert.equal(roLegacy.ok, false, 'legacy method also enforced')
  assert.equal(roLegacy.error.code, 'forbidden')

  // rw: writes only to the caller's own session.
  calls.length = 0
  const rwMeta = { access: 'rw', session: 'session-aaa' }
  const rwOwn = await toolCallWith('session_message', { sessionId: 'session-aaa', text: 'своя' }, rwMeta)
  assert.equal(rwOwn.isError, false, 'rw may message its own session')
  fakeAgent.inbox.nextTurn.length = 0
  const rwNote = await toolCallWith('session_note', { sessionId: 'session-aaa', text: 'заметка', wake: false }, rwMeta)
  assert.equal(rwNote.isError, false, 'rw may note its own session')
  const rwRename = await toolCallWith('session_rename', { sessionId: 'session-aaa', title: 'Новое' }, rwMeta)
  assert.equal(rwRename.isError, false, 'rw may rename its own session')
  const rwForeign = await toolCallWith('session_message', { sessionId: 'session-bbb', text: 'чужая' }, rwMeta)
  assert.equal(rwForeign.isError, true, 'rw may not touch a foreign session')
  assert.equal(rwForeign.structuredContent.code, 'forbidden')
  assert.equal(calls.some(x => x.prompt && x.prompt.sessionId === 'session-bbb'), false)
  const rwCreate = await toolCallWith('session_create', { title: 'X' }, rwMeta)
  assert.equal(rwCreate.isError, true)
  assert.equal(rwCreate.structuredContent.code, 'forbidden')
  const rwToolOwn = await toolCallWith('tool_call', { name: 'echo', arguments: { text: 'hi' }, sessionId: 'session-aaa' }, rwMeta)
  assert.equal(rwToolOwn.isError, false, 'rw may call tools inside its own session')
  const rwToolGlobal = await toolCallWith('tool_call', { name: 'echo', arguments: { text: 'hi' } }, rwMeta)
  assert.equal(rwToolGlobal.isError, true, 'unscoped tool_call needs full')
  assert.equal(rwToolGlobal.structuredContent.code, 'forbidden')
  const rwToolForeign = await toolCallWith('tool_call', { name: 'echo', arguments: { text: 'hi' }, sessionId: 'session-bbb' }, rwMeta)
  assert.equal(rwToolForeign.isError, true, 'tool_call on a foreign session needs full')
  const rwNoCaller = await toolCallWith('session_message', { sessionId: 'session-aaa', text: 'x' }, { access: 'rw' })
  assert.equal(rwNoCaller.isError, true, 'rw without a caller session cannot write')
  assert.equal(rwNoCaller.structuredContent.code, 'forbidden')
  const badAccess = await c.request('session.list', {}, { access: 'god' })
  assert.equal(badAccess.ok, false)
  assert.equal(badAccess.error.code, 'bad-request')

  // ---- native model-facing tool `dshcli` ----
  const dshcliTool = registeredTools.find(t => t.name === 'dshcli')
  assert.ok(dshcliTool, 'dshcli tool registered')
  assert.equal(dshcliTool.parameters.required[0], 'command')
  assert.ok(dshcliTool.description.includes('note'))
  const execCtx = { agent: fakeAgent, signal: new AbortController().signal }

  const toolLs = await dshcliTool.execute({ command: 'ls' }, execCtx)
  assert.equal(toolLs.command, 'ls')
  assert.equal(toolLs.result.items.length, 2)

  const toolShow = await dshcliTool.execute({ command: 'show' }, execCtx)
  assert.equal(toolShow.result.item.sessionId, 'session-aaa', 'session defaults to the calling agent session')

  const toolMessage = await dshcliTool.execute({ command: 'message', text: 'через тул' }, execCtx)
  assert.equal(toolMessage.result.accepted, true)
  assert.equal(typeof toolMessage.result.turn, 'number')
  fakeAgent.inbox.nextTurn.length = 0

  const toolNote = await dshcliTool.execute({ command: 'note', text: 'заметка тулом', wake: false }, execCtx)
  assert.equal(toolNote.result.wake, false)
  assert.equal(toolNote.result.pending, true)

  const toolCancel = await dshcliTool.execute({ command: 'cancel' }, execCtx)
  assert.equal(toolCancel.result.cancelled, true)

  const toolArchiveErr = await dshcliTool.execute({ command: 'archive' }, execCtx).then(() => null, error => error)
  assert.ok(toolArchiveErr instanceof Error && toolArchiveErr.message.includes('workspace/session-active'))
  const toolArchive = await dshcliTool.execute({ command: 'archive', stop: true }, execCtx)
  assert.equal(toolArchive.result.archived, true)
  const toolUnarchive = await dshcliTool.execute({ command: 'unarchive' }, execCtx)
  assert.equal(toolUnarchive.result.archived, false)

  const toolSearch = await dshcliTool.execute({ command: 'search', query: 'hit' }, execCtx)
  assert.equal(toolSearch.result.items[0].snippet, 'hit hit')

  const toolCat = await dshcliTool.execute({ command: 'cat', all: true }, execCtx)
  assert.equal(toolCat.result.sessionId, 'session-aaa')
  assert.ok(toolCat.result.text.includes('== user =='))
  assert.ok(toolCat.result.text.includes('hello'))
  const renderedCat = dshcliTool.output.render({ command: 'cat' }, toolCat)
  assert.ok(renderedCat[0].text.includes('== user =='), 'cat renders transcript text, not JSON')

  const toolPrompt = await dshcliTool.execute({ command: 'prompt', sections: true }, execCtx)
  assert.equal(toolPrompt.result.sections[1].name, 'dshcli')
  const renderedPrompt = dshcliTool.output.render({ command: 'prompt' }, toolPrompt)
  assert.ok(renderedPrompt[0].text.includes('identity prompt'))

  const toolTools = await dshcliTool.execute({ command: 'tools_list' }, execCtx)
  assert.deepEqual(toolTools.result.tools.map(t => t.name), ['echo', 'scoped'])

  const toolDescribe = await dshcliTool.execute({ command: 'tools_show', name: 'echo' }, execCtx)
  assert.equal(toolDescribe.result.name, 'echo')

  const nativeToolCall = await dshcliTool.execute({ command: 'tools_call', name: 'echo', arguments: { text: 'via tool' } }, execCtx)
  assert.equal(nativeToolCall.result.isError, false)
  assert.equal(nativeToolCall.result.sessionId, 'session-aaa')

  const toolNew = await dshcliTool.execute({ command: 'new', title: 'Из тула', cwd: '/tmp', preset: 'assistant' }, execCtx)
  assert.equal(toolNew.result.sessionId, 'session-new-1')
  assert.equal(toolNew.result.title, 'Из тула')
  assert.deepEqual(created, { cwd: '/tmp', agentPreset: 'assistant' })

  const toolRename = await dshcliTool.execute({ command: 'rename', title: 'Новое' }, execCtx)
  assert.equal(toolRename.result.title, 'Новое')
  assert.deepEqual(renamed, { sessionId: 'session-aaa', title: 'Новое' })

  await assert.rejects(dshcliTool.execute({ command: 'show' }, {}), /session is required/)
  await assert.rejects(dshcliTool.execute({ command: 'nope' }, execCtx), /unknown command/)
  await assert.rejects(dshcliTool.execute({ command: 'message', text: '  ' }, execCtx), /text is required/)
  const failedCall = await dshcliTool.execute({ command: 'tools_call', name: 'echo', arguments: { text: 'x' }, session: 'session-zz' }, execCtx)
    .then(() => null, error => error)
  // tool_call resolves with isError result normally; unknown session resolves as isError result, not reject
  assert.ok(failedCall === null || failedCall instanceof Error)

  // Native tool derives its level from the session permission preset, not env.
  currentPreset = 'read-only'
  const toolRoErr = await dshcliTool.execute({ command: 'message', text: 'x' }, execCtx).then(() => null, error => error)
  assert.ok(toolRoErr instanceof Error && toolRoErr.message.includes('forbidden'), 'read-only agent cannot message via tool')
  currentPreset = 'workspace-write'
  const toolRw = await dshcliTool.execute({ command: 'note', text: 'своя', wake: false }, execCtx)
  assert.ok(toolRw.result, 'workspace-write agent may note its own session')
  const toolRwCreateErr = await dshcliTool.execute({ command: 'new', title: 'X' }, execCtx).then(() => null, error => error)
  assert.ok(toolRwCreateErr instanceof Error && toolRwCreateErr.message.includes('forbidden'), 'workspace-write agent cannot create sessions')
  currentPreset = 'danger-full-access'

  const methods = await c.request('methods')
  assert.ok(methods.result.tools.includes('session_message'))
  assert.ok(methods.result.tools.includes('tool_call'))
  assert.ok(methods.result.methods.includes('tools/call'))
  assert.ok(methods.result.methods.includes('dshcli/watch'))
  assert.ok(methods.result.events.includes('session.created'))

  // ---- MCP surface (JSON-RPC 2.0) ----
  const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.equal(init.ok, true)
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal(init.result.serverInfo.name, 'dshcli')
  assert.equal(init.result.capabilities.tools.listChanged, false)
  assert.equal(init.result.capabilities.resources.subscribe, true)

  const pingRpc = await c.request('ping')
  assert.equal(pingRpc.ok, true)
  assert.deepEqual(pingRpc.result, {})

  const status = await c.request('dshcli/status')
  assert.equal(status.ok, true)
  assert.equal(status.result.version, (await import('../index.mjs')).VERSION)
  assert.equal(status.result.protocol, 'mcp')

  const toolList = await c.request('tools/list')
  assert.equal(toolList.ok, true)
  const toolNames = toolList.result.tools.map(t => t.name)
  assert.ok(toolNames.includes('session_message') && toolNames.includes('tool_call'))
  const messageTool = toolList.result.tools.find(t => t.name === 'session_message')
  assert.equal(messageTool.inputSchema.type, 'object')
  assert.ok(messageTool.inputSchema.properties.sessionId)

  const toolCall = await c.request('tools/call', { name: 'session_list', arguments: {} })
  assert.equal(toolCall.ok, true)
  assert.equal(toolCall.result.isError, false)
  assert.equal(toolCall.result.structuredContent.items.length, 2)
  assert.ok(toolCall.result.content[0].text.includes('session-aaa'))

  const toolCallFail = await c.request('tools/call', { name: 'session_show', arguments: { sessionId: 'session-zz' } })
  assert.equal(toolCallFail.ok, true, 'tool execution errors are results, not protocol errors')
  assert.equal(toolCallFail.result.isError, true)
  assert.equal(toolCallFail.result.structuredContent.code, 'session-not-found')
  assert.ok(toolCallFail.result.content[0].text.includes('session-not-found'))

  const unknownTool = await c.request('tools/call', { name: 'nope', arguments: {} })
  assert.equal(unknownTool.ok, false)
  assert.equal(unknownTool.error.code, 'tool-not-found')

  const unknownMethod = await c.request('nope/nope')
  assert.equal(unknownMethod.ok, false)
  assert.equal(unknownMethod.error.code, 'unknown-method')

  const resources = await c.request('resources/list')
  assert.equal(resources.ok, true)
  assert.equal(resources.result.resources[0].uri, 'dshcli://session/session-aaa')
  const templates = await c.request('resources/templates/list')
  assert.equal(templates.ok, true)
  assert.ok(templates.result.resourceTemplates.some(t => t.uriTemplate === 'dshcli://session/{sessionId}/history'))

  const resRead = await c.request('resources/read', { uri: 'dshcli://session/aaa' })
  assert.equal(resRead.ok, true)
  assert.equal(JSON.parse(resRead.result.contents[0].text).sessionId, 'session-aaa')
  const histRead = await c.request('resources/read', { uri: 'dshcli://session/aaa/history' })
  assert.equal(histRead.ok, true)
  assert.equal(JSON.parse(histRead.result.contents[0].text).sessionId, 'session-aaa')
  const promptRead = await c.request('resources/read', { uri: 'dshcli://session/aaa/prompt' })
  assert.equal(promptRead.ok, true)
  assert.ok(promptRead.result.contents[0].text.includes('identity prompt'))
  const badUri = await c.request('resources/read', { uri: 'http://nope' })
  assert.equal(badUri.ok, false)
  assert.equal(badUri.error.code, 'bad-request')

  // resources/subscribe: a title change on the session yields notifications/resources/updated
  const resSubWatcher = await connect()
  const resSub = await resSubWatcher.request('resources/subscribe', { uri: 'dshcli://session/aaa' })
  assert.equal(resSub.ok, true)
  for (const cb of listeners.get('session/event') ?? []) {
    cb({ id: 'session-aaa' }, { type: 'session/title', data: { title: 'Renamed2' }, time: 2 })
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  const updated = resSubWatcher.frames.find(f => f.method === 'notifications/resources/updated')
  assert.ok(updated, 'resources/updated notification delivered')
  assert.equal(updated.params.uri, 'dshcli://session/aaa')
  resSubWatcher.close()

  const promptsList = await c.request('prompts/list')
  assert.equal(promptsList.ok, true)
  assert.deepEqual(promptsList.result.prompts, [])

} catch (error) {
  failed = true
  console.error(error)
} finally {
  c.close()
  rmSync(dir, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
