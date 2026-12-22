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
      const request = (method, params = {}) => new Promise((done) => {
        const id = String(nextId++)
        outstanding.set(id, { resolve: done })
        socket.write(JSON.stringify({ id, method, params }) + '\n')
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
  assert.equal(ping.result.socket, socketPath)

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

  // Hooks: subscribe on a second connection, then trigger a host event.
  const watcher = await connect()
  const sub = await watcher.request('subscribe', { events: ['session.created', 'session.title'] })
  assert.equal(sub.ok, true)
  const badSub = await watcher.request('subscribe', { events: ['nope'] })
  assert.equal(badSub.ok, false)
  for (const cb of listeners.get('session/created') ?? []) {
    cb({ id: 'session-ccc', header: { cwd: '/x', createdAt: 42, parentSession: undefined } })
  }
  for (const cb of listeners.get('session/event') ?? []) {
    cb({ id: 'session-aaa' }, { type: 'session/title', data: { title: 'Renamed' }, time: 1 })
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(watcher.frames.length, 2)
  assert.equal(watcher.frames[0].event, 'session.created')
  assert.equal(watcher.frames[0].data.sessionId, 'session-ccc')
  assert.equal(watcher.frames[1].event, 'session.title')
  assert.equal(watcher.frames[1].data.title, 'Renamed')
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

  const methods = await c.request('methods')
  assert.ok(methods.result.methods.includes('tool.call'))
  assert.ok(methods.result.methods.includes('session.message'))
  assert.ok(methods.result.methods.includes('session.note'))
  assert.ok(methods.result.methods.includes('prompt.get'))
  assert.ok(methods.result.methods.includes('subscribe'))
  assert.ok(methods.result.methods.includes('methods'))
  assert.ok(methods.result.methods.includes('session.prompt'))
  assert.ok(methods.result.events.includes('session.created'))
} catch (error) {
  failed = true
  console.error(error)
} finally {
  c.close()
  rmSync(dir, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
