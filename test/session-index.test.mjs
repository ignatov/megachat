import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, utimes, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { inspect } from 'node:util'
import { basename, join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { taskRows } from '../src/AcpBridge.mjs'
import { DaemonServer } from '../src/DaemonServer.mjs'
import { JunieSessionHistoryService } from '../src/JunieSessionHistoryService.mjs'
import { RANK_WINDOW, VERSION } from '../src/SessionIndex.mjs'
import { sessionSources } from '../src/SessionSources.mjs'
import { KnownSecrets, redactSecrets } from '../src/SessionText.mjs'
import { entryText } from '../src/MegachatSearchIndex.mjs'
import { message } from '../src/messages.mjs'
import { PiMegachatService } from '../src/PiMegachatService.mjs'
import { SessionHistoryService } from '../src/SessionHistoryService.mjs'
import { SessionIndexService } from '../src/SessionIndexService.mjs'
import { waitForState } from '../src/waitForState.mjs'

const DAY = 86400000
const NOW = Date.parse('2026-11-11T12:00:00Z')
const ON = { 'sessions.index': 'on', 'sessions.days': 180 }

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'megachat-sessions-index-')))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}

/** A home directory with fixture sessions, and the listed project directories in it. */
async function fixture(t) {
  const home = await temporary(t)
  const project = join(home, 'src', 'alpha')
  const other = join(home, 'src', 'beta')
  // The encoded name of this directory starts with the encoded name of `alpha`, so only its `cwd` tells the project.
  const sibling = join(home, 'src', 'alpha-two')
  for (const directory of [project, other, sibling]) await mkdir(directory, { recursive: true })
  return { home, project, other, sibling, path: join(home, 'state', 'sessions.sqlite') }
}

const iso = time => new Date(time).toISOString()
const claudeLine = (uuid, type, content, cwd, time = NOW - DAY) =>
  `${JSON.stringify({ type, uuid, cwd, sessionId: 's', timestamp: iso(time), message: { role: type, content } })}\n`

/** Writes a Claude Code session of [cwd] and gives its path. */
async function claudeSession(home, cwd, id, lines, mtime) {
  const directory = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${id}.jsonl`)
  await writeFile(path, lines.join(''))
  if (mtime !== undefined) await utimes(path, new Date(mtime), new Date(mtime))
  return path
}

/**
 * Writes a Codex session of [cwd] and gives its path. [archived] puts it in `archived_sessions`, and [compressed] writes
 * the file `.jsonl.zst` that Codex makes of a cold session.
 */
async function codexSession(home, cwd, id, texts, mtime, { archived = false, compressed = false } = {}) {
  const directory = archived ? join(home, '.codex', 'archived_sessions') : join(home, '.codex', 'sessions', '2026', '11', '10')
  await mkdir(directory, { recursive: true })
  const path = join(directory, `rollout-2026-11-10T10-00-00-${id}.jsonl${compressed ? '.zst' : ''}`)
  const lines = [{ timestamp: iso(NOW - DAY), type: 'session_meta', payload: { id, cwd, timestamp: iso(NOW - DAY), base_instructions: { text: 'x'.repeat(500) } } },
    { timestamp: iso(NOW - DAY), type: 'response_item', payload: { type: 'message', role: 'user', id: `${id}-env`, content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    ...texts.map((text, index) => ({ timestamp: iso(NOW - DAY + index), type: 'response_item',
      payload: { type: 'message', role: index % 2 ? 'assistant' : 'user', id: `${id}-${index}`, content: [{ type: index % 2 ? 'output_text' : 'input_text', text }] } })),
    { timestamp: iso(NOW - DAY), type: 'response_item', payload: { type: 'function_call', id: `${id}-call`, call_id: 'c1', name: 'shell', arguments: '{"cmd":"ls juniper"}' } },
    { timestamp: iso(NOW - DAY), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'juniper.txt' } }]
  const text = lines.map(line => `${JSON.stringify(line)}\n`).join('')
  await writeFile(path, compressed ? zstdCompressSync(text) : text)
  if (mtime !== undefined) await utimes(path, new Date(mtime), new Date(mtime))
  return path
}

async function piSession(home, cwd, id, texts) {
  const directory = join(home, '.pi', 'agent', 'sessions', `--${cwd.slice(1).replace(/\//g, '-')}--`)
  await mkdir(directory, { recursive: true })
  const path = join(directory, `2026-11-10T10-00-00-000Z_${id}.jsonl`)
  const lines = [{ type: 'session', version: 3, id, timestamp: iso(NOW - DAY), cwd },
    ...texts.map((text, index) => ({ type: 'message', id: `e${index}`, parentId: null, timestamp: iso(NOW - DAY + index),
      message: index % 2 ? { role: 'assistant', content: [{ type: 'text', text }, { type: 'toolCall', id: 't', name: 'read', arguments: { path: 'notes.md' } }], timestamp: NOW - DAY + index }
        : { role: 'user', content: [{ type: 'text', text }], timestamp: NOW - DAY + index } })),
    { type: 'message', id: 'r1', parentId: null, timestamp: iso(NOW - DAY + 99), message: { role: 'toolResult', toolCallId: 't', toolName: 'read', content: [{ type: 'text', text: 'pine result' }], isError: false, timestamp: NOW - DAY + 99 } }]
  await writeFile(path, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
  return path
}

/** A state with the listed directories that the test changes, and the task and summary records of the service. */
function fakeState({ workspaces = [], projects = [] } = {}) {
  let value = { megachatWorkspace: null, workspaces, projects }
  const listeners = new Set()
  const record = { tasks: [], summaries: [], offs: 0 }
  return Object.assign(record, {
    snapshot: async () => value,
    watch: async () => {
      let listener
      return { value, start(callback) { listener = callback; listeners.add(callback) }, stop: async () => { listeners.delete(listener) } }
    },
    set(next) { value = { ...value, ...next }; for (const listener of listeners) listener({ kind: 'value', value }) },
    sessionsTask: async task => { record.tasks.push(task) },
    sessionsIndexed: async summary => { record.summaries.push(summary) },
    sessionsOff: async () => { record.offs++ },
  })
}

/** A file system that counts each call, so a test proves which session files the import touched. */
function countingFs() {
  const calls = []
  const wrap = name => (...args) => { calls.push([name, String(args[0])]); return fsp[name](...args) }
  return { calls, readdir: wrap('readdir'), stat: wrap('stat'), open: wrap('open') }
}

/** A file system that fails to open each path in [blocked], as for a file with the mode 000. */
function blockingFs(blocked = new Set()) {
  const open = (path, ...args) => blocked.has(String(path))
    ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' })) : fsp.open(path, ...args)
  const opened = []
  return { blocked, opened, readdir: fsp.readdir, stat: fsp.stat, open: (path, ...args) => { opened.push(String(path)); return open(path, ...args) } }
}

/** A watch that records the roots and lets a test send a change. */
function fakeWatch() {
  const watchers = []
  const watch = (root, options, listener) => {
    const watcher = { root, options, listener, closed: false, close() { watcher.closed = true }, on() {} }
    watchers.push(watcher)
    return watcher
  }
  return { watch, watchers, change: (root, file) => watchers.filter(item => item.root === root && !item.closed).forEach(item => item.listener('change', file)) }
}

const clock = (now = NOW) => ({ value: now, now() { return this.value } })
/** Timers that never fire, so the size poll of the live table does not run in a test of the index. */
const stillTimers = { setInterval: () => undefined, clearInterval() {} }

/**
 * An index service of the fixture. The live table of the session logs reads each session file of the machine, so it
 * gets its own file system: a test that counts the reads of the import does not count its reads.
 */
async function service(t, { home, path }, state, options = {}) {
  const watch = fakeWatch()
  const index = new SessionIndexService({ path, state, home, environment: {}, watch: watch.watch, clock: options.clock ?? clock(), debounceMs: 10,
    catalog: { fs: fsp, timers: stillTimers }, ...options })
  await mkdir(join(home, 'state'), { recursive: true })
  t.after(() => index.close())
  return { index, watch }
}

const hits = async (index, agent, cwd, query) => (await index.store.search(agent, cwd, query.split(' '))).hits

test('the import reads only complete appended lines, and imports a file again after a truncation or a rotation', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const state = fakeState({ workspaces: [project] })
  const path = await claudeSession(home, project, 'one', [
    claudeLine('u1', 'user', 'Find the alpha juniper note', project),
    claudeLine('a1', 'assistant', [{ type: 'text', text: 'The alpha note is here.' }], project),
    // A writer has not completed this line yet.
    claudeLine('u2', 'user', 'gamma question', project).trimEnd(),
  ])
  const { index, watch } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  assert.equal((await hits(index, 'claude', project, 'juniper')).length, 1)
  assert.equal((await hits(index, 'claude', project, 'gamma')).length, 0, 'A line without a newline stays unread')
  assert.equal((await index.store.counts()).entries, 2)

  await appendFile(path, `\n${claudeLine('a2', 'assistant', 'delta answer', project)}`)
  watch.change(join(home, '.claude', 'projects'), `${project.replace(/[^a-zA-Z0-9]/g, '-')}/one.jsonl`)
  await index.idle()
  assert.equal((await hits(index, 'claude', project, 'gamma')).length, 1)
  assert.equal((await hits(index, 'claude', project, 'delta')).length, 1)
  assert.equal((await index.store.counts()).entries, 4, 'The import read only the appended lines')

  // A truncation: the file is shorter than the imported part.
  await writeFile(path, claudeLine('u9', 'user', 'zeta restart', project))
  await index.catchUp(project)
  assert.equal((await hits(index, 'claude', project, 'juniper')).length, 0)
  assert.equal((await hits(index, 'claude', project, 'zeta')).length, 1)
  assert.equal((await index.store.counts()).entries, 1)

  // A rotation: another file of the same size takes the path, so only its inode tells the change.
  const before = await stat(path)
  const rotated = `${path}.new`
  await writeFile(rotated, claudeLine('u8', 'user', 'iota restart', project))
  await rename(rotated, path)
  const after = await stat(path)
  assert.equal(after.size, before.size)
  assert.notEqual(after.ino, before.ino)
  await index.catchUp(project)
  assert.equal((await hits(index, 'claude', project, 'zeta')).length, 0)
  assert.equal((await hits(index, 'claude', project, 'iota')).length, 1)
})

test('a file that a writer rewrote in place, also to a larger size, is imported again from its start', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const path = await claudeSession(home, project, 'one', [
    claudeLine('u1', 'user', 'alpha juniper', project), claudeLine('a1', 'assistant', 'beta answer', project)])
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  const before = await stat(path)
  await writeFile(path, [claudeLine('u7', 'user', 'kappa first', project), claudeLine('a7', 'assistant', 'lambda second', project),
    claudeLine('u8', 'user', 'zeta third', project)].join(''))
  const after = await stat(path)
  assert.equal(after.ino, before.ino)
  assert.ok(after.size > before.size)
  await index.catchUp(project)
  assert.equal((await hits(index, 'claude', project, 'juniper')).length, 0, 'The old entries leave the index')
  for (const word of ['kappa', 'lambda', 'third']) assert.equal((await hits(index, 'claude', project, word)).length, 1, word)
  assert.equal((await index.store.counts()).entries, 3)

  // A rewrite to the same size with another last line.
  const same = (await readFile(path, 'utf8')).replace('zeta third', 'iota third')
  await writeFile(path, same)
  await utimes(path, new Date(NOW), new Date(NOW))
  await index.catchUp(project)
  assert.equal((await hits(index, 'claude', project, 'zeta')).length, 0)
  assert.equal((await hits(index, 'claude', project, 'iota')).length, 1)

  // A rewrite to the same size that changes only bytes before the last 128: the hash of the tail stays the same.
  const head = (await readFile(path, 'utf8')).replace('kappa first', 'sigma first')
  assert.ok(Buffer.byteLength(head) - Buffer.byteLength(head.slice(0, head.indexOf('sigma'))) > 128)
  await writeFile(path, head)
  await utimes(path, new Date(NOW + 1000), new Date(NOW + 1000))
  await index.catchUp(project)
  assert.equal((await hits(index, 'claude', project, 'kappa')).length, 0)
  assert.equal((await hits(index, 'claude', project, 'sigma')).length, 1)
  assert.equal((await index.store.counts()).entries, 3)
  // A file without a change of its size and its time gets no new read at the next start.
  await index.close()
  const fs = countingFs()
  const quiet = await service(t, directories, fakeState({ workspaces: [project] }), { fs })
  await quiet.index.apply(ON)
  await quiet.index.idle()
  assert.ok(!fs.calls.some(([name, file]) => name === 'open' && file === path), 'A pass reads no file without a change')
  assert.equal((await hits(quiet.index, 'claude', project, 'sigma')).length, 1)
})

test('a fork with copied entries keeps each entry one time', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const shared = [claudeLine('u1', 'user', 'The shared juniper plan', project), claudeLine('a1', 'assistant', 'Plan accepted.', project)]
  await claudeSession(home, project, 'original', shared, NOW - 2 * DAY)
  await claudeSession(home, project, 'fork', [...shared, claudeLine('u2', 'user', 'Only in the fork', project)], NOW - DAY)
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  assert.equal((await index.store.counts()).entries, 3)
  assert.equal((await hits(index, 'claude', project, 'juniper')).length, 1)
  assert.equal((await hits(index, 'claude', project, 'fork')).length, 1)
})

test('the archived and the compressed Codex sessions enter the index with the age limit, the cut and the secret filter', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const live = await codexSession(home, project, 'live', ['juniper live question', 'answer'], NOW - DAY)
  const cold = await codexSession(home, project, 'cold', ['juniper cold question', 'answer'], NOW - 10 * DAY, { compressed: true })
  const archived = await codexSession(home, project, 'archived', ['juniper archived question', 'answer'], NOW - 20 * DAY, { archived: true })
  // The last line of a compressed file has no newline here, and it counts.
  const secret = `juniper packed ${'q'.repeat(3000)}`
  const packed = await codexSession(home, project, 'packed', [secret, 'password=hunter2hunter2'], NOW - 30 * DAY, { archived: true, compressed: true })
  await writeFile(packed, zstdCompressSync(zstdDecompressSync(await readFile(packed)).toString('utf8').trimEnd()))
  await utimes(packed, new Date(NOW - 30 * DAY), new Date(NOW - 30 * DAY))
  await codexSession(home, project, 'ancient', ['juniper ancient question', 'answer'], NOW - 200 * DAY, { archived: true, compressed: true })
  // Codex reads the plain file first, so the compressed file of the same session stays out.
  await codexSession(home, project, 'both', ['juniper both plain', 'answer'], NOW - DAY)
  await codexSession(home, project, 'both', ['juniper both stale', 'answer'], NOW - DAY, { compressed: true })
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  assert.deepEqual((await hits(index, 'codex', project, 'juniper')).map(hit => hit.session.sessionId).sort(), ['archived', 'both', 'cold', 'live', 'packed'])
  assert.equal((await hits(index, 'codex', project, 'stale')).length, 0)
  const session = await index.store.session('codex', project, 'packed')
  const { entries } = await index.store.entries(session.id)
  assert.ok(entries[0].text.length <= 2000 && entries[0].clipped)
  assert.ok(entries.some(entry => entry.text === `password=${message('sessions.secret')}`), 'The filter reads the last line')
  assert.equal((await hits(index, 'codex', project, 'hunter2')).length, 0)
  // An archived or a compressed file holds no running session, so the live table of agents_running does not read it.
  assert.ok(index.logs.records.has(live))
  for (const path of [cold, archived, packed]) assert.ok(!index.logs.records.has(path), path)
  assert.equal(index.logs.sources.filter(source => source.agent === 'codex').length, 1)
})

test('a Codex session keeps its entries when Codex compresses its file and when the user archives it', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const plain = await codexSession(home, project, 'moved', ['juniper moved question', 'answer'], NOW - DAY)
  const { index, watch } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  const count = (await index.store.counts()).entries
  const sessions = join(home, '.codex', 'sessions')
  const archive = join(home, '.codex', 'archived_sessions')
  const name = basename(plain)
  const day = join('2026', '11', '10')
  // Codex writes the compressed file next to the plain file, then it deletes the plain file.
  await writeFile(`${plain}.zst`, zstdCompressSync(await readFile(plain)))
  watch.change(sessions, join(day, `${name}.zst`))
  await index.idle()
  assert.equal((await index.store.counts()).entries, count)
  await rm(plain)
  watch.change(sessions, join(day, name))
  await index.idle()
  assert.equal((await hits(index, 'codex', project, 'moved')).length, 1)
  assert.equal((await index.store.counts()).entries, count, 'The compressed file has each entry')
  // An archive moves the file. The watch can tell the new path before the old one.
  await mkdir(archive, { recursive: true })
  await rename(`${plain}.zst`, join(archive, `${name}.zst`))
  watch.change(archive, `${name}.zst`)
  await index.idle()
  watch.change(sessions, join(day, `${name}.zst`))
  await index.idle()
  assert.equal((await hits(index, 'codex', project, 'moved')).length, 1)
  assert.equal((await index.store.counts()).entries, count, 'The archived file has each entry')
  // A restore of the session gives a plain file again in the tree of the sessions.
  await writeFile(plain, zstdDecompressSync(await readFile(join(archive, `${name}.zst`))))
  await rm(join(archive, `${name}.zst`))
  watch.change(sessions, join(day, name))
  watch.change(archive, `${name}.zst`)
  await index.idle()
  assert.equal((await index.store.counts()).entries, count)
  assert.equal((await index.store.files()).length, 1)
})

test('only the sessions of the listed directories enter the index, and a new listed directory brings its old sessions', async t => {
  const directories = await fixture(t)
  const { home, project, other, sibling } = directories
  await claudeSession(home, project, 'inside', [claudeLine('u1', 'user', 'juniper inside', project)])
  const outsideClaude = await claudeSession(home, other, 'outside', [claudeLine('u1b', 'user', 'juniper outside', other)])
  await claudeSession(home, sibling, 'sibling', [claudeLine('u1c', 'user', 'juniper sibling', sibling)])
  await claudeSession(home, join(project, 'sub'), 'below', [claudeLine('u1d', 'user', 'juniper below', join(project, 'sub'))])
  await codexSession(home, other, 'codex-outside', ['juniper codex question', 'answer'])
  const fs = countingFs()
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state, { fs })
  await index.apply(ON)
  await index.idle()
  assert.deepEqual((await hits(index, 'claude', project, 'juniper')).map(hit => hit.session.sessionId).sort(), ['below', 'inside'])
  assert.equal(await index.store.hasSessions('claude', other), false)
  assert.equal(await index.store.hasSessions('claude', sibling), false)
  assert.equal(await index.store.hasSessions('codex', other), false)
  assert.ok(!fs.calls.some(([, file]) => file === outsideClaude), 'The import did not open a Claude file of another project')

  state.set({ projects: [other] })
  await index.idle()
  assert.equal((await hits(index, 'claude', other, 'juniper')).length, 1)
  assert.equal((await hits(index, 'codex', other, 'juniper')).length, 1)
  assert.equal(await index.store.hasSessions('claude', sibling), false)

  state.set({ projects: [] })
  await index.idle()
  assert.equal(await index.store.hasSessions('claude', other), false, 'A removed directory takes its sessions out')
})

test('with the consent off, Megachat reads no session file, watches nothing and keeps no index file', async t => {
  const directories = await fixture(t)
  const { home, project, path } = directories
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper', project)])
  await piSession(home, project, 'pi-one', ['pine question', 'pine answer'])
  await mkdir(join(home, 'state'), { recursive: true })
  await writeFile(path, 'an index from an earlier consent')
  const fs = countingFs()
  const watch = fakeWatch()
  const fake = fauxProvider()
  fake.setResponses(Array(20).fill(fauxAssistantMessage('Summary told.')))
  const models = createModels()
  models.setProvider(fake.provider)
  const model = fake.getModel()
  const providers = { claude: { list: async () => ({ sessions: [], nextCursor: null }), read: async () => { throw new Error('none') }, close() {} } }
  // The default is on, so the user stored off.
  const settingsPath = join(home, 'state', 'settings.json')
  await writeFile(settingsPath, JSON.stringify({ schema: 1, onboarding: 'done', defaults: 2, values: { 'sessions.index': 'off' } }), { mode: 0o600 })
  const main = await PiMegachatService.open(new MemoryStorage(), models, { provider: model.provider, modelId: model.id }, providers, {
    sessionsPath: path, settingsPath, home, environment: {}, sessionIndex: { fs, watch: watch.watch, clock: clock(), debounceMs: 10 } })
  await main.state.addWorkspace(project)
  const tasks = []
  const watcher = await main.state.watch()
  watcher.start(call => { if (call.kind === 'value' && call.value.sessionIndex?.task) tasks.push(call.value.sessionIndex.task) })
  t.after(async () => { await watcher.stop(); await main.close() })
  await main.resume()
  const tool = async (name, args) => {
    const item = main.extension().tools.find(entry => entry.name === `agents_${name}`)
    return JSON.parse((await item.execute(args)).output[0].text)
  }
  await assert.rejects(stat(path), { code: 'ENOENT' }, 'Megachat deletes the index file without the consent')
  assert.match(await readFile(new URL('../resources/instructions-onboarding.md', import.meta.url), 'utf8'),
    /"Index past Claude, Codex and pi sessions in your projects, and read the logs of the agent sessions that run on this machine to show their status\? Megachat reads the content of a session only when you ask\. Everything stays local\."/)
  const setup = await readFile(new URL('../resources/instructions-onboarding.md', import.meta.url), 'utf8')
  assert.ok(setup.includes('The default is on.'))
  assert.ok(setup.includes('off deletes the index and the table of the running sessions'))
  assert.ok(setup.includes('Set sessions.index to on only when the user agrees.'))
  assert.ok((await readFile(new URL('../resources/instructions-onboarding-ghost.md', import.meta.url), 'utf8'))
    .includes('For the index of past sessions, the likely answer keeps the current value, for example "Keep the index on".'))
  await assert.rejects(tool('sessions', { cwd: project, agent: 'pi', query: 'pine' }), { message: message('error.sessionsIndexOff') })
  assert.deepEqual((await tool('sessions', { cwd: project, query: 'juniper' })).pages.map(page => page.agent), ['claude'])
  assert.deepEqual((await tool('settings', { action: 'get' })).sessionIndex, { state: 'off' })
  assert.deepEqual(fs.calls, [])
  assert.deepEqual(watch.watchers, [])

  await tool('settings', { action: 'set', key: 'sessions.index', value: 'on' })
  await main.sessionIndex.idle()
  assert.ok(fs.calls.length > 0)
  assert.equal(watch.watchers.length, 5)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const found = await tool('sessions', { cwd: project, agent: 'pi', query: 'pine' })
  assert.equal(found.pages[0].source, 'index')
  assert.equal(found.pages[0].matches[0].sessionId, 'pi-one')
  assert.equal(found.index.state, 'ready')
  assert.equal((await tool('settings', { action: 'get' })).sessionIndex.sessions, 2)

  // The first pass shows a background task with its progress, then the summary becomes one event turn.
  assert.ok(tasks.length >= 1)
  assert.deepEqual(tasks[0], { id: tasks[0].id, done: 0, total: 2 })
  assert.match(tasks[0].id, /^sessions:[a-z0-9-]+:0$/)
  const rows = taskRows({ runs: {}, sessionIndex: { task: tasks[0] } })
  assert.deepEqual([...rows.values()], [{ name: message('sessions.task'), description: message('sessions.task.progress', 0, 2), canStop: false }])
  const settled = await waitForState(main.state, value => {
    const events = Object.keys(value.inputs).filter(id => id.startsWith('sessions:'))
    return events.length && !value.current ? { value, events } : undefined
  })
  assert.equal(settled.events.length, 1)
  assert.equal(settled.value.sessionIndex.task, null)
  assert.equal(settled.value.sessionIndex.summary, null)
  const event = (await main.root.entries({ order: 'descending' }, 50, undefined, BACKGROUND_CONTEXT)).items.find(entry => entry.kind === 'air.megachat.event')
  assert.equal(event.data.type, 'sessions')
  assert.equal(event.data.sessions, 2)
  assert.equal(event.data.projects, 1)
  assert.deepEqual(event.data.agents, { claude: 1, codex: 0, pi: 1, junie: 0 })
  // The pi session ends with a tool result, so it is unfinished. The Claude session ends with a prompt.
  assert.deepEqual(event.data.unfinished.map(session => session.sessionId).sort(), ['one', 'pi-one'])
  assert.match(entryText(event).text, /^Past sessions indexed: 2 sessions in 1 projects\n/, 'The history search finds the summary')

  await tool('settings', { action: 'set', key: 'sessions.index', value: 'off' })
  await assert.rejects(stat(path), { code: 'ENOENT' })
  assert.ok(watch.watchers.every(item => item.closed))
  await assert.rejects(tool('sessions', { cwd: project, agent: 'pi', query: 'pine' }), { message: message('error.sessionsIndexOff') })
})

test('the first pass imports the projects of an IDE first and the newest files first, and shows its progress', async t => {
  const directories = await fixture(t)
  const { home, project, other } = directories
  const order = [
    await claudeSession(home, project, 'ide-new', [claudeLine('u1', 'user', 'one', project)], NOW - 2 * DAY),
    await claudeSession(home, project, 'ide-old', [claudeLine('u2', 'user', 'two', project)], NOW - 5 * DAY),
    await claudeSession(home, other, 'known-newest', [claudeLine('u3', 'user', 'three', other)], NOW - DAY),
  ]
  const fs = countingFs()
  const state = fakeState({ workspaces: [project], projects: [other] })
  const { index } = await service(t, directories, state, { fs })
  await index.apply(ON)
  await index.idle()
  const opened = [...new Set(fs.calls.filter(([name, file]) => name === 'open' && file.endsWith('.jsonl')).map(([, file]) => file))]
  assert.deepEqual(opened, order)
  assert.deepEqual(state.tasks.map(task => task && [task.done, task.total]), [[0, 3], [1, 3], [2, 3], null])
  assert.equal(new Set(state.tasks.filter(Boolean).map(task => task.id)).size, 3, 'Each step is a task of its own')
  assert.equal(state.summaries.length, 1)
  assert.deepEqual([state.summaries[0].sessions, state.summaries[0].projects], [3, 2])
})

test('a first pass that finds no session gives no summary', async t => {
  const directories = await fixture(t)
  const state = fakeState({ workspaces: [directories.project] })
  const { index } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  assert.equal((await index.status()).state, 'ready')
  assert.deepEqual(state.summaries, [])
})

test('a file that the import cannot read does not stop the pass, and the import reads it again after its next change', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  await claudeSession(home, project, 'new', [claudeLine('u1', 'user', 'juniper new', project)], NOW - DAY)
  const bad = await claudeSession(home, project, 'bad', [claudeLine('u2', 'user', 'juniper bad', project)], NOW - 2 * DAY)
  await claudeSession(home, project, 'old', [claudeLine('u3', 'user', 'juniper old', project)], NOW - 3 * DAY)
  const fs = blockingFs(new Set([bad]))
  const state = fakeState({ workspaces: [project] })
  const { index, watch } = await service(t, directories, state, { fs })
  await index.apply(ON)
  await index.idle()
  assert.equal(state.tasks.at(-1), null, 'The task of the pass ends')
  assert.equal((await index.status()).state, 'ready')
  assert.equal(state.summaries.length, 1)
  assert.deepEqual((await hits(index, 'claude', project, 'juniper')).map(hit => hit.session.sessionId).sort(), ['new', 'old'])
  assert.equal(await index.catchUp(project), true, 'A search is complete without the unreadable file')
  fs.opened.length = 0
  await index.catchUp(project)
  assert.ok(!fs.opened.includes(bad), 'The import does not read the unreadable file again before it changes')

  // A change of the unreadable file, and of a file that becomes unreadable after the first pass.
  const root = join(home, '.claude', 'projects')
  const name = file => `${project.replace(/[^a-zA-Z0-9]/g, '-')}/${file}.jsonl`
  const newPath = join(root, name('new'))
  await appendFile(newPath, claudeLine('u4', 'user', 'juniper newer', project))
  fs.blocked.add(newPath)
  watch.change(root, name('new'))
  await index.idle()
  fs.blocked.clear()
  await appendFile(bad, claudeLine('u5', 'user', 'juniper later', project))
  watch.change(root, name('bad'))
  await index.idle()
  assert.deepEqual((await hits(index, 'claude', project, 'juniper')).map(hit => hit.session.sessionId).sort(), ['bad', 'new', 'old'])
  await appendFile(newPath, claudeLine('u6', 'user', 'juniper newest', project))
  watch.change(root, name('new'))
  await index.idle()
  assert.equal((await hits(index, 'claude', project, 'newer')).length, 1, 'The import reads the lines that it could not read before')
})

test('a file that becomes readable again without a change enters the index at the next pass or at a watch event of it', async t => {
  const directories = await fixture(t)
  const { home, project, other } = directories
  const fresh = await claudeSession(home, project, 'fresh', [claudeLine('u1', 'user', 'juniper fresh', project)], NOW - DAY)
  const known = await claudeSession(home, project, 'known', [claudeLine('u2', 'user', 'juniper known', project)], NOW - 2 * DAY)
  const fs = blockingFs(new Set([fresh]))
  const state = fakeState({ workspaces: [project] })
  const first = await service(t, directories, state, { fs })
  await first.index.apply(ON)
  await first.index.idle()
  assert.deepEqual((await hits(first.index, 'claude', project, 'juniper')).map(hit => hit.session.sessionId), ['known'])
  // A file in the index becomes unreadable, and a writer adds a line.
  fs.blocked.add(known)
  await appendFile(known, claudeLine('u3', 'user', 'juniper later', project))
  const root = join(home, '.claude', 'projects')
  const name = file => `${project.replace(/[^a-zA-Z0-9]/g, '-')}/${file}.jsonl`
  first.watch.change(root, name('known'))
  await first.index.idle()
  // A chmod gives the read permission back: no size, inode or modification time changes.
  fs.blocked.clear()
  fs.opened.length = 0
  assert.equal(await first.index.catchUp(project), true)
  assert.deepEqual(fs.opened, [], 'A search does not try an unreadable file again')
  // The next pass, here for a new listed directory, reads both files.
  state.set({ projects: [other] })
  await first.index.idle()
  assert.deepEqual((await hits(first.index, 'claude', project, 'juniper')).map(hit => hit.session.sessionId).sort(), ['fresh', 'known'])
  assert.equal((await hits(first.index, 'claude', project, 'later')).length, 1, 'The file in the index keeps its offset')
  assert.equal((await first.index.store.counts()).entries, 3)
  assert.deepEqual((await first.index.store.files()).map(row => row.state), ['indexed', 'indexed'])

  // A watch event of the file, as macOS gives for a chmod, also reads it.
  const third = await claudeSession(home, project, 'third', [claudeLine('u4', 'user', 'juniper third', project)], NOW - DAY)
  fs.blocked.add(third)
  first.watch.change(root, name('third'))
  await first.index.idle()
  assert.equal((await hits(first.index, 'claude', project, 'third')).length, 0)
  fs.blocked.clear()
  first.watch.change(root, name('third'))
  await first.index.idle()
  assert.equal((await hits(first.index, 'claude', project, 'third')).length, 1)
})

test('a pass that failed runs again on the next change of a session file', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper', project)])
  const state = fakeState({ workspaces: [project] })
  const snapshot = state.snapshot
  let failures = 1
  state.snapshot = async () => { if (failures-- > 0) throw new Error('A state that cannot be read'); return snapshot() }
  const { index, watch } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  assert.equal((await index.status()).state, 'importing')
  watch.change(join(home, '.claude', 'projects'), `${project.replace(/[^a-zA-Z0-9]/g, '-')}/one.jsonl`)
  await index.idle()
  assert.equal((await index.status()).state, 'ready')
  assert.equal(state.summaries.length, 1)
})

test('a root of a provider that does not exist at the start gets its watch when it appears', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  // A watch fails for a path that does not exist, as fs.watch does.
  const watch = fakeWatch()
  const strict = (root, options, listener) => {
    if (!existsSync(root)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return watch.watch(root, options, listener)
  }
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state, { watch: strict })
  await index.apply(ON)
  await index.idle()
  assert.deepEqual(watch.watchers.map(item => [item.root, Boolean(item.options.recursive)]), [[home, false], [home, false], [home, false], [home, false], [home, false]])
  await claudeSession(home, project, 'later', [claudeLine('u1', 'user', 'juniper later', project)])
  watch.change(home, 'unrelated.txt')
  await index.idle()
  assert.equal(watch.watchers.filter(item => !item.closed).length, 5, 'A change of another name tries no watch')
  watch.change(home, '.claude')
  await index.idle()
  const root = join(home, '.claude', 'projects')
  assert.ok(watch.watchers.some(item => item.root === root && !item.closed && item.options.recursive))
  assert.equal((await hits(index, 'claude', project, 'juniper')).length, 1, 'A pass imports the files of the new root')
  const logPath = join(root, project.replace(/[^a-zA-Z0-9]/g, '-'), 'later.jsonl')
  assert.equal(index.logs.records.get(logPath)?.read, true, 'The live table reads the files of the new root')
  const newest = await new SessionHistoryService(state, { claude: liveSource(project) }, index).readNewest({ agent: 'claude', sessionId: 'later' })
  assert.equal(newest.entries.at(-1).text, 'juniper later')
  assert.equal(newest.index.state, 'ready', 'A read from the end of a log gives the state of the index')
  await appendFile(join(root, `${project.replace(/[^a-zA-Z0-9]/g, '-')}`, 'later.jsonl'), claudeLine('u2', 'user', 'juniper second', project))
  watch.change(root, `${project.replace(/[^a-zA-Z0-9]/g, '-')}/later.jsonl`)
  await index.idle()
  assert.equal((await hits(index, 'claude', project, 'second')).length, 1)
})

test('a start of the index that failed runs again at the next apply of the settings', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper', project)])
  const path = join(home, 'later', 'sessions.sqlite')
  const { index, watch } = await service(t, { ...directories, path }, fakeState({ workspaces: [project] }))
  await assert.rejects(index.apply(ON))
  assert.deepEqual(await index.status(), { state: 'off' })
  assert.deepEqual(watch.watchers, [])
  await mkdir(join(home, 'later'))
  await index.apply(ON)
  await index.idle()
  assert.equal((await index.status()).state, 'ready')
  assert.equal((await hits(index, 'claude', project, 'juniper')).length, 1)
})

test('a start that failed in the live table closes the index file and the live table, and the next apply starts both', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper', project)])
  let failures = 1
  const timers = { setInterval: (...args) => { if (failures-- > 0) throw new Error('No timer'); return setInterval(...args) }, clearInterval }
  const { index, watch } = await service(t, directories, fakeState({ workspaces: [project] }), { catalog: { timers } })
  await assert.rejects(index.apply(ON), /No timer/)
  assert.deepEqual(await index.status(), { state: 'off' })
  assert.deepEqual([index.index, index.catalog, index.logs, watch.watchers.length], [undefined, undefined, undefined, 0])
  await index.apply(ON)
  await index.idle()
  assert.equal((await index.status()).state, 'ready')
  assert.ok(index.logs.records.has(join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'one.jsonl')))
})

test('the age limit skips old sessions, and a session that gets too old leaves the index at the next start', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const old = await claudeSession(home, project, 'old', [claudeLine('u1', 'user', 'ancient juniper', project)], NOW - 40 * DAY)
  await claudeSession(home, project, 'recent', [claudeLine('u2', 'user', 'recent juniper', project)], NOW - 20 * DAY)
  const fs = countingFs()
  const state = fakeState({ workspaces: [project] })
  const time = clock()
  const first = await service(t, directories, state, { fs, clock: time })
  await first.index.apply({ 'sessions.index': 'on', 'sessions.days': 30 })
  await first.index.idle()
  assert.deepEqual((await hits(first.index, 'claude', project, 'juniper')).map(hit => hit.session.sessionId), ['recent'])
  assert.ok(!fs.calls.some(([name, file]) => name === 'open' && file === old), 'The import did not read the old file')
  await first.index.close()

  time.value = NOW + 15 * DAY
  const second = await service(t, directories, state, { clock: time })
  await second.index.apply({ 'sessions.index': 'on', 'sessions.days': 30 })
  await second.index.idle()
  assert.equal(await second.index.store.hasSessions('claude', project), false)
  await second.index.apply({ 'sessions.index': 'on', 'sessions.days': 0 })
  await second.index.idle()
  assert.equal((await hits(second.index, 'claude', project, 'juniper')).length, 2, 'The value 0 takes each session')
  assert.equal(state.summaries.length, 1, 'Only the first pass of the index file gives a summary')
})

test('the index keeps about 2 KB of an entry and replaces what looks like a secret', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const secrets = ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFGHIJKLMNOPQRSTUV_wxyz', 'xoxb-1234567890-abcdefghij', 'AKIAIOSFODNN7EXAMPLE',
    'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'password=hunter2hunter2', '"api_key": "Zq9vX2mL7pR4tY8w"', 'TOKEN: abcd1234efgh5678']
  const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----'
  const output = `${secrets.join('\n')}\n${key}\ntotal_tokens: 123456789\n${'x'.repeat(5000)} tailmarker`
  await claudeSession(home, project, 'secret', [
    claudeLine('a1', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat .env' } }], project),
    claudeLine('u1', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: output }], project),
  ])
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  const session = await index.store.session('claude', project, 'secret')
  const { entries } = await index.store.entries(session.id)
  assert.deepEqual(entries.map(entry => [entry.role, entry.tool]), [['assistant', 'call'], ['tool', 'result']])
  const stored = entries[1]
  assert.ok(stored.text.length <= 2000)
  assert.equal(stored.clipped, true)
  for (const secret of ['abcdefghijklmnopqrstuvwxyz012345', 'ghp_abcdef', 'github_pat_', 'xoxb-', 'AKIAIOSFODNN7EXAMPLE', 'eyJhbGci',
    'hunter2', 'Zq9vX2mL7pR4tY8w', 'abcd1234efgh5678', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ'])
    assert.ok(!stored.text.includes(secret), secret)
  assert.ok(stored.text.includes(message('sessions.secret')))
  assert.ok(stored.text.includes('password='), 'The name of an assignment stays')
  assert.ok(stored.text.includes('123456789'), 'A number stays')
  assert.equal((await hits(index, 'claude', project, 'hunter2')).length, 0)
  assert.equal((await hits(index, 'claude', project, 'tailmarker')).length, 0)
  assert.equal((await hits(index, 'claude', project, 'xxxx')).length, 1)
})

test('the secret filter finds an assignment in a JSON text with escaped quotes, as in a tool call', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  await claudeSession(home, project, 'write', [claudeLine('a1', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Write',
    input: { file_path: 'config.json', content: '{"password": "hunter2hunter2", "api_key": "Zq9vX2mL7pR4tY8w"}' } }], project)])
  const codex = await codexSession(home, project, 'curl', ['juniper question', 'answer'])
  await appendFile(codex, `${JSON.stringify({ timestamp: iso(NOW - DAY), type: 'response_item', payload: { type: 'function_call', id: 'curl-call',
    call_id: 'c2', name: 'shell', arguments: JSON.stringify({ cmd: `curl -d '{"password":"s3cr3tvalue9"}' https://x` }) } })}\n`)
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  const texts = []
  for (const [agent, id] of [['claude', 'write'], ['codex', 'curl']]) {
    const session = await index.store.session(agent, project, id)
    texts.push(...(await index.store.entries(session.id)).entries.map(entry => entry.text))
  }
  const all = texts.join('\n')
  for (const secret of ['hunter2hunter2', 'Zq9vX2mL7pR4tY8w', 's3cr3tvalue9']) assert.ok(!all.includes(secret), secret)
  assert.ok(all.includes(`\\"password\\": \\"${message('sessions.secret')}`), 'The name of the field stays')
  assert.ok(all.includes('config.json'))
  const marker = message('sessions.secret')
  assert.equal(redactSecrets('DB_PASSWORD=s3cr3tvalue'), `DB_PASSWORD=${marker}`)
  assert.equal(redactSecrets('https://x/?access_token=abcd1234efgh5678&x=1'), `https://x/?access_token=${marker}&x=1`)
  assert.equal(redactSecrets('SPRING_DATASOURCE_HIKARI_CONNECTION_POOL_PASSWORD=s3cr3tvalue'), `SPRING_DATASOURCE_HIKARI_CONNECTION_POOL_PASSWORD=${marker}`)
  assert.equal(redactSecrets('total_tokens: 123456789'), 'total_tokens: 123456789')
  // A long line of hex with dashes took about 17 ms with an unbounded name before the bound of the name.
  const line = 'a1f-'.repeat(1000)
  const start = performance.now()
  redactSecrets(line)
  assert.ok(performance.now() - start < 50)
})

test('the secret filter replaces the password of a URL, Basic authentication and a passphrase in quotes, and keeps the text around them', () => {
  const marker = message('sessions.secret')
  const replaced = [
    ['git clone https://alice:Tr0ub4dor3@git.example.com/team/repo.git', `git clone https://alice:${marker}@git.example.com/team/repo.git`],
    ['redis://:s3cretpass@cache.example.com:6379/0', `redis://:${marker}@cache.example.com:6379/0`],
    ['DATABASE_URL=postgres://app:p%40ss:word@db.example.com/app', `DATABASE_URL=postgres://app:${marker}@db.example.com/app`],
    ['Authorization: Basic YWxpY2U6czNjcjN0', `Authorization: Basic ${marker}`],
    ['{"cmd":"curl -H \\"authorization: basic YWxpY2U6czNjcjN0\\" https://x"}', `{"cmd":"curl -H \\"authorization: basic ${marker}\\" https://x"}`],
    ['curl -u alice:Tr0ub4dor3 https://api.example.com', `curl -u alice:${marker} https://api.example.com`],
    ['curl -s --user=alice:Tr0ub4dor3 https://api.example.com', `curl -s --user=alice:${marker} https://api.example.com`],
    ['PASSPHRASE="correct horse battery staple"', `PASSPHRASE="${marker}"`],
    ["passphrase: 'correct horse battery staple'", `passphrase: '${marker}'`],
    ['{\\"password\\": \\"correct horse battery staple\\"}', `{\\"password\\": \\"${marker}\\"}`],
    ['"secret": "it\'s a long phrase, with commas; and more"', `"secret": "${marker}"`],
  ]
  for (const [text, expected] of replaced) assert.equal(redactSecrets(text), expected, text)
  const kept = [
    'Write to alice@example.com about the release.',
    'mailto:alice@example.com',
    'git remote add origin git@github.com:owner/repo.git',
    'ssh://git@github.com/owner/repo.git',
    'https://alice@example.com/path',
    'http://localhost:8080/path?q=1:2',
    'Reset the password of the user, then sign in again.',
    'password: see the vault',
    'Basic usage of the tool is simple, and basic auth works.',
    'Basic test',
    'git push -u origin main',
    'docker run -u 1000:1000 image',
    '"token": "12345678 90"',
  ]
  for (const text of kept) assert.equal(redactSecrets(text), text)
  // Each new pattern takes a linear time on a long line of its own start.
  for (const line of ['a.'.repeat(2000), 'curl -u '.repeat(500), 'Basic '.repeat(700), 'password="'.repeat(400), `http://a:${'b'.repeat(4000)}`]) {
    const start = performance.now()
    redactSecrets(line)
    assert.ok(performance.now() - start < 50, line.slice(0, 10))
  }
})

test('an index file of the version before the filter of URLs, Basic authentication and passphrases is made again', async t => {
  const directories = await fixture(t)
  const { home, project, path } = directories
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper https://alice:Tr0ub4dor3@git.example.com/repo', project)])
  const state = fakeState({ workspaces: [project] })
  const first = await service(t, directories, state)
  await first.index.apply(ON)
  await first.index.idle()
  await first.index.close()
  // A file of the version 2 holds the text that the filter of that version kept.
  const raw = new DatabaseSync(path)
  raw.exec("UPDATE meta SET version = 2; UPDATE texts SET text = 'juniper https://alice:Tr0ub4dor3@git.example.com/repo'")
  raw.close()
  const second = await service(t, directories, state)
  await second.index.apply(ON)
  await second.index.idle()
  const session = await second.index.store.session('claude', project, 'one')
  const [entry] = (await second.index.store.entries(session.id)).entries
  assert.equal(entry.text, `juniper https://alice:${message('sessions.secret')}@git.example.com/repo`)
})

// Invented values in the shape of a gateway key: no known prefix, so only the pattern of `/wire/` or the exact value finds them.
const WIRE_KEY = 'Qm7Tz2Lw9Xc4Vb8Nk1Rj6Hs3Fd5Gp0Ya2Ue'
const OTHER_WIRE_KEY = 'Pk3Wq8Zr1Xn6Cm9Vt4Bs7Lh2Jd5Fg0Ka8Ty'

test('the secret filter removes the path segment after /wire/ of a URL, whatever its shape, and keeps the rest of the URL', () => {
  const marker = message('sessions.secret')
  const replaced = [
    [`ANTHROPIC_BASE_URL=http://127.0.0.1:41234/wire/${WIRE_KEY}`, `ANTHROPIC_BASE_URL=http://127.0.0.1:41234/wire/${marker}`],
    [`https://gateway.example.test/api/wire/${WIRE_KEY}/anthropic/v1/messages`, `https://gateway.example.test/api/wire/${marker}/anthropic/v1/messages`],
    [`POST http://127.0.0.1:9/wire/sk-test-${WIRE_KEY}/v1/messages?beta=true`, `POST http://127.0.0.1:9/wire/${marker}/v1/messages?beta=true`],
    [`{"ANTHROPIC_BASE_URL":"http://127.0.0.1:9/wire/${WIRE_KEY}/"}`, `{"ANTHROPIC_BASE_URL":"http://127.0.0.1:9/wire/${marker}/"}`],
    [`env: export X=1 BASE=HTTP://localhost:8080/Wire/${WIRE_KEY} done`, `env: export X=1 BASE=HTTP://localhost:8080/Wire/${marker} done`],
  ]
  for (const [text, expected] of replaced) {
    assert.equal(redactSecrets(text), expected, text)
    // A text that the filter changed already stays.
    assert.equal(redactSecrets(expected), expected, expected)
  }
  const kept = [
    'The wire/ directory holds the codec, see src/wire/Codec.kt and /wire/ of the docs.',
    'https://github.com/google/wire',
    'http://127.0.0.1:9/wire/',
    'https://example.test/wireless/abc',
  ]
  for (const text of kept) assert.equal(redactSecrets(text), text)
  for (const line of [`http://a/${'b/'.repeat(2000)}`, 'http://a/wire/'.repeat(500), `${'http://a'.repeat(1000)}/wire/x`, 'h://'.repeat(1000)]) {
    const start = performance.now()
    redactSecrets(line)
    assert.ok(performance.now() - start < 50, line.slice(0, 10))
  }
})

test('the secret filter removes each exact value that the daemon knows, also when no pattern matches, and shows the values nowhere', () => {
  const marker = message('sessions.secret')
  const known = new KnownSecrets()
  const address = `http://127.0.0.1:41234/proxy/${WIRE_KEY}`
  known.add(WIRE_KEY, address, 'short', undefined, 7)
  // An address without `/wire/` and a key without a known prefix go only through the exact values.
  assert.equal(redactSecrets(`base ${address} and key ${WIRE_KEY}.`, known), `base ${marker} and key ${marker}.`)
  assert.equal(redactSecrets(`key ${WIRE_KEY}.`), `key ${WIRE_KEY}.`)
  // A value shorter than 8 characters is ignored, so a common word stays.
  assert.equal(redactSecrets('a short text', known), 'a short text')
  // A key that changes keeps its earlier value, so an older output of a child loses it too.
  known.add(OTHER_WIRE_KEY)
  assert.equal(redactSecrets(`${WIRE_KEY} ${OTHER_WIRE_KEY}`, known), `${marker} ${marker}`)
  // The values stay in a private field. An inspection, a JSON text and a text of the object hold none of them.
  for (const shown of [inspect(known, { showHidden: true, depth: 10 }), JSON.stringify(known), String(known)]) assert.ok(!shown.includes(WIRE_KEY), shown)
  // The newest 32 values stay.
  const many = new KnownSecrets()
  const values = Array.from({ length: 40 }, (_, index) => `value-${String(index).padStart(2, '0')}-xyz`)
  many.add(...values)
  assert.equal(redactSecrets(values[0], many), values[0])
  assert.equal(redactSecrets(values[39], many), marker)
  assert.equal(redactSecrets(values[8], many), marker)
})

test('the import of the session index, the live table and the read from the end of a log remove the exact values that the daemon knows', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const address = `http://127.0.0.1:41234/proxy/${WIRE_KEY}`
  const path = await claudeSession(home, project, 'printed', [
    `${JSON.stringify({ type: 'custom-title', customTitle: `Check ${WIRE_KEY}`, sessionId: 'printed' })}\n`,
    claudeLine('u1', 'user', `juniper the base is ${address} now`, project),
  ])
  const secrets = new KnownSecrets()
  secrets.add(WIRE_KEY, address)
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state, { secrets })
  await index.apply(ON)
  await index.idle()
  const session = await index.store.session('claude', project, 'printed')
  const [entry] = (await index.store.entries(session.id)).entries
  const marker = message('sessions.secret')
  assert.equal(entry.text, `juniper the base is ${marker} now`)
  const [hit] = await hits(index, 'claude', project, 'juniper')
  assert.equal(hit.session.title, `Check ${marker}`)
  // The live table of agents_running keeps the title in the memory and in the table logs of sessions.sqlite.
  await index.logs.idle()
  assert.equal(index.logs.get(path).title, `Check ${marker}`)
  assert.equal((await index.index.logs()).find(row => row.path === path).title, `Check ${marker}`)
  // agents_session_history with the order newest reads the log itself.
  const newest = await new SessionHistoryService(state, { claude: liveSource(project) }, index).readNewest({ agent: 'claude', sessionId: 'printed' })
  assert.equal(newest.session.title, `Check ${marker}`)
  assert.equal(newest.entries.at(-1).text, `juniper the base is ${marker} now`)
})

test('an index file of the version before the filter of /wire/ is made again', async t => {
  const directories = await fixture(t)
  const { home, project, path } = directories
  const url = `http://127.0.0.1:9/wire/${WIRE_KEY}/v1`
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', `juniper ${url}`, project)])
  const state = fakeState({ workspaces: [project] })
  const first = await service(t, directories, state)
  await first.index.apply(ON)
  await first.index.idle()
  await first.index.close()
  // A file of the version 3 holds the text that the filter of that version kept.
  assert.ok(VERSION >= 4)
  const raw = new DatabaseSync(path)
  raw.exec(`UPDATE meta SET version = 3; UPDATE texts SET text = 'juniper ${url}'`)
  raw.close()
  const second = await service(t, directories, state)
  await second.index.apply(ON)
  await second.index.idle()
  const session = await second.index.store.session('claude', project, 'one')
  const [entry] = (await second.index.store.entries(session.id)).entries
  assert.equal(entry.text, `juniper http://127.0.0.1:9/wire/${message('sessions.secret')}/v1`)
})

test('a title of a session goes through the secret filter and the limit of a title', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345'
  const custom = `Deploy with ${key} ${'y'.repeat(5000)}`
  await claudeSession(home, project, 'titled', [
    `${JSON.stringify({ type: 'custom-title', customTitle: custom, sessionId: 'titled' })}\n`,
    claudeLine('u1', 'user', 'juniper prompt', project),
  ])
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  const [hit] = await hits(index, 'claude', project, 'Deploy')
  assert.ok(hit.session.title.startsWith(`Deploy with ${message('sessions.secret')}`), hit.session.title.slice(0, 80))
  assert.ok(hit.session.title.length <= 200)
  assert.ok(hit.entry.text.length <= 200)
  assert.equal((await hits(index, 'claude', project, 'abcdefghijklmnop')).length, 0)
  assert.ok(!JSON.stringify(state.summaries).includes('abcdefghijklmnop'), 'The summary has no secret')
  assert.ok(state.summaries[0].unfinished[0].title.length <= 200)
})

test('a version change makes the index again from the session files without a second summary', async t => {
  const directories = await fixture(t)
  const { home, project, path } = directories
  await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper', project)])
  const state = fakeState({ workspaces: [project] })
  const first = await service(t, directories, state)
  await first.index.apply(ON)
  await first.index.idle()
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  await first.index.close()
  const raw = new DatabaseSync(path)
  raw.exec("UPDATE meta SET version = 0; DELETE FROM entries; INSERT INTO entries (session, agent, key, role, clipped) VALUES (1, 'claude', 'stale', 'user', 0)")
  raw.close()
  const second = await service(t, directories, state)
  await second.index.apply(ON)
  await second.index.idle()
  assert.equal((await hits(second.index, 'claude', project, 'juniper')).length, 1)
  assert.equal((await second.index.store.counts()).entries, 1)
  assert.equal(state.summaries.length, 1)
})

test('a file of the version 1 is made again with the live table, and the live table reads the session files again', async t => {
  const directories = await fixture(t)
  const { home, project, path } = directories
  const log = await claudeSession(home, project, 'one', [claudeLine('u1', 'user', 'juniper', project)])
  const state = fakeState({ workspaces: [project] })
  const first = await service(t, directories, state)
  await first.index.apply(ON)
  await first.index.idle()
  await first.index.close()
  // A file of the version 1: the table files has no hash, the live table has a row of a file that is gone, and the
  // row of the session file has a title that an older parser could have given.
  const raw = new DatabaseSync(path)
  raw.exec(`UPDATE meta SET version = 1; ALTER TABLE files DROP COLUMN tail; UPDATE logs SET title = 'old title';
    INSERT INTO logs (path, agent, ino, size, offset) VALUES ('${join(home, 'gone.jsonl')}', 'claude', '1', 1, 1)`)
  raw.close()
  const second = await service(t, directories, state)
  await second.index.apply(ON)
  await second.index.idle()
  const check = new DatabaseSync(path, { readOnly: true })
  const rows = check.prepare('SELECT path, session_id, title FROM logs').all().map(row => [row.path, row.session_id, row.title])
  const columns = check.prepare("SELECT name FROM pragma_table_info('files')").all().map(row => row.name)
  check.close()
  assert.deepEqual(rows, [[log, 'one', null]], 'The rows of the live table come from the session files again')
  assert.equal(second.index.logs.records.get(log).title, undefined)
  assert.deepEqual([...second.index.logs.records.keys()], [log])
  assert.ok(columns.includes('tail'))
  assert.equal((await hits(second.index, 'claude', project, 'juniper')).length, 1)
})

/** A live source of Claude Code that records its calls. */
function liveSource(cwd) {
  const calls = []
  return { calls, list: async () => { calls.push('list'); return { sessions: [{ sessionId: 'live', title: 'A live juniper session', cwd }], nextCursor: null } },
    read: async () => { calls.push('read'); return { session: { sessionId: 'live', cwd }, entries: [{ id: '1', role: 'user', text: 'juniper live' }], nextCursor: null } },
    close() {} }
}

test('a Claude Code and a pi session that Air archived show archived: true, and a session that Air reopened does not', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const record = (type, field, title) => `${JSON.stringify({ type, [field]: title, sessionId: 's' })}\n`
  await claudeSession(home, project, 'done', [claudeLine('d1', 'user', 'about juniper', project), record('custom-title', 'customTitle', '[archived] Fix the build'),
    record('agent-name', 'agentName', '[archived] Fix the build')])
  await claudeSession(home, project, 'reopened', [claudeLine('r1', 'user', 'about juniper', project), record('custom-title', 'customTitle', '[archived] Old'),
    record('custom-title', 'customTitle', 'Old')])
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state)
  const sessions = new SessionHistoryService(state, { claude: liveSource(project), codex: liveSource(project) }, index)
  await index.apply(ON)
  await index.idle()
  const listed = await sessions.search({ cwd: project, agent: 'claude' })
  const flags = Object.fromEntries(listed.pages[0].matches.map(match => [match.sessionId, match.archived === true]))
  assert.deepEqual(flags, { done: true, reopened: false })
})

test('the tools answer from the index, page through it, and fall back to the live source', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  await claudeSession(home, project, 'indexed', Array.from({ length: 25 }, (_, index) =>
    claudeLine(`m${index}`, index % 2 ? 'assistant' : 'user', `message ${index} about juniper`, project, NOW - DAY + index)))
  await piSession(home, project, 'pi-one', ['pine question', 'pine answer'])
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state)
  const claude = liveSource(project)
  const codex = liveSource(project)
  const sessions = new SessionHistoryService(state, { claude, codex }, index)
  await assert.rejects(sessions.search({ cwd: project, agent: 'pi' }), { code: 'sessionsIndexOff' })
  await index.apply(ON)
  await index.idle()

  const found = await sessions.search({ cwd: project, query: 'juniper' })
  assert.deepEqual(found.pages.map(page => [page.agent, page.source]), [['claude', 'index'], ['codex', undefined], ['pi', 'index']])
  assert.equal(found.pages[0].matches.length, 1, 'One match for each session')
  assert.equal(found.pages[0].matches[0].sessionId, 'indexed')
  assert.match(found.pages[0].matches[0].text, /juniper/)
  assert.equal(found.pages[0].complete, true)
  assert.deepEqual(claude.calls, [])
  assert.deepEqual(codex.calls, ['list'], 'The index has no Codex session here, so the live source answers')
  assert.equal(found.index.state, 'ready')

  const listed = await sessions.search({ cwd: project, agent: 'claude' })
  assert.equal(listed.pages[0].matches[0].title, 'message 0 about juniper')
  const short = await sessions.search({ cwd: project, agent: 'claude', query: 'ju' })
  assert.equal(short.pages[0].source, undefined, 'A short query goes to the live source')

  const first = await sessions.read({ cwd: project, agent: 'claude', sessionId: 'indexed' })
  assert.equal(first.source, 'index')
  assert.equal(first.index.state, 'ready', 'A read gives the state of the index')
  assert.equal(first.entries.length, 20)
  assert.deepEqual([first.entries[0].id, first.entries[0].role, first.entries[0].timestamp], ['m0', 'user', iso(NOW - DAY)])
  const rest = await sessions.read({ cwd: project, agent: 'claude', sessionId: 'indexed', cursor: first.nextCursor })
  assert.equal(rest.entries.length, 5)
  assert.equal(rest.nextCursor, null)
  await assert.rejects(sessions.read({ cwd: project, agent: 'codex', sessionId: 'indexed', cursor: first.nextCursor }), { code: 'invalid' })
  const pi = await sessions.read({ cwd: project, agent: 'pi', sessionId: 'pi-one', query: 'pine' })
  assert.deepEqual(pi.entries.map(entry => [entry.role, entry.tool ?? null]), [['user', null], ['assistant', 'call'], ['tool', 'result']])
  await assert.rejects(sessions.read({ cwd: project, agent: 'pi', sessionId: 'missing' }), { code: 'missing' })
  const live = await sessions.read({ cwd: project, agent: 'codex', sessionId: 'live' })
  assert.equal(live.entries[0].text, 'juniper live')
  assert.equal(live.index.state, 'ready')

  await index.apply({ ...ON, 'sessions.index': 'off' })
  await assert.rejects(sessions.read({ cwd: project, agent: 'claude', sessionId: 'indexed', cursor: first.nextCursor }), { code: 'invalid' })
  assert.deepEqual((await sessions.search({ cwd: project, query: 'juniper' })).pages.map(page => page.agent), ['claude', 'codex'])
})

test('a failed catch-up gives an incomplete page and does not fail the session tools', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const path = await claudeSession(home, project, 'grows', [claudeLine('u1', 'user', 'juniper one', project)])
  await piSession(home, project, 'pi-one', ['pine question', 'pine answer'])
  const fs = blockingFs()
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state, { fs })
  const sessions = new SessionHistoryService(state, { claude: liveSource(project), codex: liveSource(project) }, index)
  await index.apply(ON)
  await index.idle()
  await appendFile(path, claudeLine('u2', 'user', 'juniper two', project))
  fs.blocked.add(path)
  const found = await sessions.search({ cwd: project, query: 'juniper' })
  assert.deepEqual(found.pages.map(page => [page.agent, page.source]), [['claude', 'index'], ['codex', undefined], ['pi', 'index']])
  assert.equal(found.pages[0].complete, false)
  assert.equal(found.pages[0].error, message('sessions.incomplete'))
  assert.equal(found.pages[1].matches[0].sessionId, 'live', 'The live page stays')
  const read = await sessions.read({ cwd: project, agent: 'pi', sessionId: 'pi-one' })
  assert.equal(read.source, 'index')
  assert.equal(read.entries[0].text, 'pine question')
})

test('the search pages through more sessions than one page holds', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  for (let number = 0; number < 23; number++)
    await claudeSession(home, project, `s${number}`, [claudeLine(`u${number}`, 'user', `juniper ${number}`, project)], NOW - number * 1000)
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  const sessions = new SessionHistoryService(fakeState({ workspaces: [project] }), { claude: liveSource(project) }, index)
  await index.apply(ON)
  await index.idle()
  const seen = new Set()
  let page = (await sessions.search({ cwd: project, agent: 'claude', query: 'juniper' })).pages[0]
  for (;;) {
    for (const match of page.matches) seen.add(match.sessionId)
    if (!page.nextCursor) break
    page = (await sessions.search({ cwd: project, agent: 'claude', query: 'juniper', cursor: page.nextCursor })).pages[0]
  }
  assert.equal(seen.size, 23)
})

test('a search past the ranked window shows each session one time', async t => {
  const directories = await fixture(t)
  const { project } = directories
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  const file = name => ({ path: join(project, `${name}.jsonl`), agent: 'claude', size: 1, mtimeMs: NOW, ino: name })
  const entries = (name, count) => Array.from({ length: count }, (_, number) => ({ key: `${name}-${number}`, role: 'user', text: `juniper ${name} ${number}`, clipped: false }))
  await index.store.write(file('a'), { sessionId: 'a', cwd: project }, entries('a', RANK_WINDOW + 3), 1)
  await index.store.write(file('b'), { sessionId: 'b', cwd: project }, entries('b', 1), 1)
  await index.store.write(file('c'), { sessionId: 'c', cwd: project }, entries('c', 1), 1)
  const seen = []
  let position
  do {
    const page = await index.store.search('claude', project, ['juniper'], position)
    seen.push(...page.hits.map(hit => hit.session.sessionId))
    position = page.next
  } while (position)
  assert.deepEqual(seen.sort(), ['a', 'b', 'c'])
})

test('a later page shows each session one time also after new entries of the searched directory', async t => {
  const directories = await fixture(t)
  const { project } = directories
  const { index } = await service(t, directories, fakeState({ workspaces: [project] }))
  await index.apply(ON)
  await index.idle()
  const store = index.store
  const file = (name, mtimeMs = NOW) => ({ path: join(project, `${name}.jsonl`), agent: 'claude', size: 1, mtimeMs, ino: name })
  const names = Array.from({ length: 12 }, (_, number) => `s${number}`)
  for (const [number, name] of names.entries())
    await store.write(file(name, NOW - number * 1000), { sessionId: name, cwd: project }, [{ key: name, role: 'user', text: `juniper ${name}`, clipped: false }], 1)

  const first = await store.search('claude', project, ['juniper'])
  assert.equal(first.hits.length, 10)
  // The session of the agent that searches gets new entries with the query between two pages.
  await store.write(file('x'), { sessionId: 'x', cwd: project }, [{ key: 'x1', role: 'user', text: 'juniper juniper juniper', clipped: false }], 1)
  await store.write(file(first.hits[0].session.sessionId), { sessionId: first.hits[0].session.sessionId, cwd: project },
    [{ key: 'again', role: 'user', text: 'juniper juniper juniper juniper', clipped: false }], 1)
  const second = await store.search('claude', project, ['juniper'], first.next)
  const seen = [...first.hits, ...second.hits].map(hit => hit.session.sessionId)
  assert.deepEqual([...seen].sort(), [...names].sort(), 'Each session of the first page is on one page, and the new session waits for a new search')
  assert.equal(second.next, undefined)

  const listed = (await store.list('claude', project))
  const page = listed.sessions.map(session => session.sessionId)
  const others = [...names, 'x'].filter(name => !page.includes(name))
  assert.equal(others.length, 3)
  // The oldest session becomes the last active one between two pages.
  await store.write(file(others[2], NOW + 1000), { sessionId: others[2], cwd: project }, [{ key: 'active', role: 'user', text: 'active', clipped: false }], 1)
  const rest = await store.list('claude', project, listed.next)
  assert.deepEqual(rest.sessions.map(session => session.sessionId), others.slice(0, 2), 'No session of the first page comes again')
})

test('the child MCP tools accept pi and say that the index is off', async t => {
  const directories = await fixture(t)
  const { project } = directories
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state)
  const server = new DaemonServer({ sessions: new SessionHistoryService(state, { claude: liveSource(project) }, index) })
  await server.listen()
  const config = server.historyConfiguration()
  const client = new Client({ name: 'child-test', version: '1' })
  t.after(async () => { await client.close(); await server.close() })
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers: Object.fromEntries(config.headers.map(header => [header.name, header.value])) },
  }))
  const off = await client.callTool({ name: 'sessions', arguments: { cwd: project, agent: 'pi', query: 'pine' } })
  assert.equal(off.isError, true)
  assert.match(off.content[0].text, /index of past sessions is off/)
  const read = await client.callTool({ name: 'session_history', arguments: { cwd: project, agent: 'pi', sessionId: 'x' } })
  assert.equal(read.isError, true)
})

test('each source parses a line into the session data and one entry with its key, role, time and tool kind', () => {
  const [claude, codex, archive, pi, junie] = sessionSources({ home: '/home/user', environment: {} })
  assert.deepEqual([claude.root, codex.root, archive.root, pi.root, junie.root], ['/home/user/.claude/projects', '/home/user/.codex/sessions',
    '/home/user/.codex/archived_sessions', '/home/user/.pi/agent/sessions', '/home/user/.junie/sessions'])
  assert.deepEqual(sessionSources({ home: '/h', environment: { PI_CODING_AGENT_SESSION_DIR: '/pi', CODEX_HOME: '/cx', JUNIE_HOME: '/jn' } }).map(source => source.root).slice(1),
    ['/cx/sessions', '/cx/archived_sessions', '/pi', '/jn/sessions'])
  const parse = (source, value, path = '/p/s1.jsonl') => source.parse(value, JSON.stringify(value), path)
  const time = '2026-11-10T10:00:00.000Z'
  assert.deepEqual(parse(claude, { type: 'assistant', uuid: 'u', cwd: '/w', timestamp: time,
    message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'tool_use', name: 'Read', input: { file: 'a' } }] } }),
  { meta: { sessionId: 's1', cwd: '/w' }, entry: { key: 'u', role: 'assistant', tool: 'call', timestamp: Date.parse(time), text: 'Read {"file":"a"}' }, step: 'call' })
  assert.equal(parse(claude, { type: 'user', uuid: 'v', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'out' }] }] } }).entry.tool, 'result')
  assert.equal(parse(claude, { type: 'user', uuid: 'w', isSidechain: true, message: { content: 'side' } }).entry, undefined)
  assert.deepEqual(parse(claude, { type: 'ai-title', aiTitle: 'Named' }).meta, { sessionId: 's1', title: 'Named', titleRank: 2 })
  assert.deepEqual(parse(codex, { type: 'session_meta', timestamp: time, payload: { id: 'c1', cwd: '/w', timestamp: time } }).meta,
    { sessionId: 'c1', cwd: '/w', startedAt: Date.parse(time) })
  assert.deepEqual(parse(codex, { type: 'response_item', timestamp: time, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /w' }] } }), {})
  assert.deepEqual(parse(codex, { type: 'response_item', timestamp: time, payload: { type: 'function_call_output', call_id: 'k', output: 'done' } }).entry,
    { key: 'k:output', role: 'tool', tool: 'result', timestamp: Date.parse(time), text: 'done' })
  assert.deepEqual(parse(pi, { type: 'session', id: 'p1', cwd: '/w', timestamp: time }).meta, { sessionId: 'p1', cwd: '/w', startedAt: Date.parse(time) })
  assert.deepEqual(parse(pi, { type: 'message', id: 'ab12', timestamp: time, message: { role: 'user', content: 'hello' } }).entry,
    { key: `ab12:${time}`, role: 'user', timestamp: Date.parse(time), text: 'hello' })
  const ms = Date.parse(time)
  assert.deepEqual(parse(junie, { kind: 'UserPromptEvent', requestId: 'req-1', prompt: 'hello junie', timestampMs: ms }, '/jn/sessions/session-1/events.jsonl'),
    { meta: { sessionId: 'session-1' }, entry: { key: 'req-1', role: 'user', timestamp: ms, text: 'hello junie' }, step: 'prompt' })
  assert.deepEqual(parse(junie, { kind: 'SessionA2uxEvent', timestampMs: ms, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'st-1', result: 'done junie' } } }, '/jn/sessions/session-1/events.jsonl'),
    { meta: { sessionId: 'session-1' }, entry: { key: 'result:st-1', role: 'assistant', timestamp: ms, text: 'done junie' }, step: 'reply' })
  assert.equal(parse(junie, { kind: 'SessionA2uxEvent', timestampMs: ms, event: { agentEvent: { kind: 'TerminalBlockUpdatedEvent', stepId: 'st-2', status: 'IN_PROGRESS', command: 'npm test' } } }, '/jn/sessions/session-1/events.jsonl').entry.tool, 'call')
  assert.equal(parse(junie, { kind: 'SessionA2uxEvent', timestampMs: ms, event: { agentEvent: { kind: 'TerminalBlockUpdatedEvent', stepId: 'st-2', status: 'COMPLETED', command: 'npm test', output: 'ok' } } }, '/jn/sessions/session-1/events.jsonl').entry.tool, 'result')
  assert.equal(claude.relevant('-w/s1.jsonl', [{ cwd: '/w' }]), true)
  assert.equal(claude.relevant('-x/s1.jsonl', [{ cwd: '/w' }]), false)
  assert.equal(claude.relevant('-w/s1/subagents/a.jsonl', [{ cwd: '/w' }]), false)
  assert.equal(pi.relevant('--w-sub--/a.jsonl', [{ cwd: '/w' }]), true)
  assert.equal(codex.relevant('2026/11/10/rollout-x.jsonl'), true)
  assert.equal(junie.relevant('session-1/events.jsonl'), true)
  assert.equal(junie.relevant('session-1/summary.json'), false)
  assert.equal(junie.sessionFile('session-1/session_metadata.json'), 'session-1/events.jsonl')
  assert.equal(junie.sessionFile('session-1/summary.json'), 'session-1/events.jsonl')
  assert.equal(junie.sessionFile('session-1/other.txt'), undefined)
})

test('Junie sessions enter the index with summary.json and index.jsonl metadata, deduplicate replayed steps, and answer search and read', async t => {
  const directories = await fixture(t)
  const { home, project, other } = directories
  const sessionsRoot = join(home, '.junie', 'sessions')
  const writeJunie = async (id, cwd, events, { summary = true, metadata, indexLine = false } = {}) => {
    const dir = join(sessionsRoot, id)
    await mkdir(dir, { recursive: true })
    if (summary) await writeFile(join(dir, 'summary.json'), JSON.stringify({ sessionId: id, projectDir: cwd, taskName: `Task ${id}`, createdAt: NOW - DAY, updatedAt: NOW - 1000 }))
    if (metadata) await writeFile(join(dir, 'session_metadata.json'), JSON.stringify(metadata))
    if (indexLine) await appendFile(join(sessionsRoot, 'index.jsonl'), `${JSON.stringify({ sessionId: id, projectDir: cwd, taskName: `Indexed ${id}`, createdAt: NOW - DAY, updatedAt: NOW - 2000 })}\n`)
    const path = join(dir, 'events.jsonl')
    await writeFile(path, events.map(event => `${JSON.stringify(event)}\n`).join(''))
    await utimes(path, new Date(NOW - 1000), new Date(NOW - 1000))
    return path
  }
  await writeJunie('session-junie-1', project, [
    { kind: 'UserPromptEvent', requestId: 'p1', presentablePrompt: 'Fix juniper build', timestampMs: NOW - 5000 },
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 4000, event: { agentEvent: { kind: 'TerminalBlockUpdatedEvent', stepId: 't1', status: 'IN_PROGRESS', command: 'npm test' } } },
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 3000, event: { agentEvent: { kind: 'TerminalBlockUpdatedEvent', stepId: 't1', status: 'COMPLETED', command: 'npm test', output: 'juniper ok password=hunter2hunter2' } } },
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 2000, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'r1', result: 'The juniper build is green.' } } },
    // Junie replays completed blocks with the same stepId; the index must keep each entry once.
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 1500, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'r1', result: 'The juniper build is green.' } } },
    { kind: 'TaskState', state: 'COMPLETED', timestampMs: NOW - 1000 },
  ], { metadata: { explicitTitle: 'Explicit Junie title' } })
  // An older Junie session without summary.json resolves its projectDir from index.jsonl.
  await writeJunie('session-junie-legacy', project, [
    { kind: 'UserPromptEvent', requestId: 'p2', prompt: 'Legacy juniper check', timestampMs: NOW - 6000 },
  ], { summary: false, indexLine: true })
  // A Junie session in another unlisted directory must stay outside the index.
  await writeJunie('session-junie-other', other, [
    { kind: 'UserPromptEvent', requestId: 'p3', prompt: 'Other juniper check', timestampMs: NOW - 6000 },
  ])
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  const sessions = new SessionHistoryService(state, { claude: liveSource(project), codex: liveSource(project), junie: liveSource(project) }, index)
  const found = await sessions.search({ cwd: project, query: 'juniper' })
  const juniePage = found.pages.find(page => page.agent === 'junie')
  assert.equal(juniePage.source, 'index')
  assert.deepEqual(juniePage.matches.map(match => match.sessionId).sort(), ['session-junie-1', 'session-junie-legacy'])
  const read = await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-1' })
  assert.equal(read.source, 'index')
  assert.equal(read.session.title, 'Explicit Junie title')
  assert.deepEqual(read.entries.map(entry => [entry.role, entry.tool ?? null]), [['user', null], ['assistant', 'call'], ['tool', 'result'], ['assistant', null]])
  assert.ok(!read.entries[2].text.includes('hunter2'), 'The secret filter runs on Junie tool results')
  assert.equal(read.entries[3].text, 'The juniper build is green.')
  assert.equal(state.summaries[0].agents.junie, 2)
})

test('Junie ResultBlockUpdatedEvent updates with the same stepId replace incomplete text in the index', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const dir = join(home, '.junie', 'sessions', 'session-junie-update')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'summary.json'), JSON.stringify({ sessionId: 'session-junie-update', projectDir: project, taskName: 'Update task', createdAt: NOW - DAY, updatedAt: NOW - 2000 }))
  const eventsPath = join(dir, 'events.jsonl')
  const initialEvents = [
    { kind: 'UserPromptEvent', requestId: 'p1', presentablePrompt: 'Explain the patch', timestampMs: NOW - 5000 },
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 4000, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'r1', result: 'First partial answer' } } },
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 3500, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'r1', result: 'First partial answer completed with emerald details' } } },
    { kind: 'SessionA2uxEvent', timestampMs: NOW - 3000, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'r2', result: 'Draft about amber' } } },
  ]
  await writeFile(eventsPath, initialEvents.map(event => `${JSON.stringify(event)}\n`).join(''))
  await utimes(eventsPath, new Date(NOW - 3000), new Date(NOW - 3000))
  const state = fakeState({ workspaces: [project] })
  const { index } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  const live = new JunieSessionHistoryService({ home, environment: {} })
  const sessions = new SessionHistoryService(state, { claude: liveSource(project), codex: liveSource(project), junie: live }, index)

  const before = await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-update' })
  assert.equal(before.source, 'index')
  assert.deepEqual(before.entries.map(entry => entry.text), [
    'Explain the patch',
    'First partial answer completed with emerald details',
    'Draft about amber',
  ])
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'emerald' })).pages[0].matches.length, 1)
  assert.equal((await index.store.counts()).entries, 3)

  // A second ResultBlockUpdatedEvent for r2 appends later in events.jsonl and replaces the stored draft.
  const appended = { kind: 'SessionA2uxEvent', timestampMs: NOW - 1000, event: { agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId: 'r2', result: 'Final answer with sapphire conclusion' } } }
  await appendFile(eventsPath, `${JSON.stringify(appended)}\n`)
  await utimes(eventsPath, new Date(NOW - 1000), new Date(NOW - 1000))
  assert.equal(await index.catchUp(project), true)

  const after = await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-update' })
  const direct = await live.read(project, 'session-junie-update', null)
  assert.equal(after.source, 'index')
  assert.deepEqual(after.entries.map(entry => entry.text), direct.entries.map(entry => entry.text))
  assert.deepEqual(after.entries.map(entry => entry.text), [
    'Explain the patch',
    'First partial answer completed with emerald details',
    'Final answer with sapphire conclusion',
  ])
  assert.equal((await index.store.counts()).entries, 3, 'Updating an existing step keeps the entry count unchanged')
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'sapphire' })).pages[0].matches.length, 1)
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'amber' })).pages[0].matches.length, 0, 'Replaced draft text leaves the trigram index')
})

test('Junie explicitTitle changes in session_metadata.json refresh the index after catchUp and watch without touching events.jsonl', async t => {
  const directories = await fixture(t)
  const { home, project } = directories
  const sessionsRoot = join(home, '.junie', 'sessions')
  const dir = join(sessionsRoot, 'session-junie-title')
  await mkdir(dir, { recursive: true })
  const metadataPath = join(dir, 'session_metadata.json')
  const eventsPath = join(dir, 'events.jsonl')
  await writeFile(join(dir, 'summary.json'), JSON.stringify({ sessionId: 'session-junie-title', projectDir: project, taskName: 'Summary fallback title', createdAt: NOW - DAY, updatedAt: NOW - 2000 }))
  await writeFile(metadataPath, JSON.stringify({ explicitTitle: 'Initial explicit title' }))
  await writeFile(eventsPath, `${JSON.stringify({ kind: 'UserPromptEvent', requestId: 'p1', prompt: 'Check metadata refresh', timestampMs: NOW - 2000 })}\n`)
  await utimes(eventsPath, new Date(NOW - 2000), new Date(NOW - 2000))
  const eventsBefore = await stat(eventsPath)

  const state = fakeState({ workspaces: [project] })
  const { index, watch } = await service(t, directories, state)
  await index.apply(ON)
  await index.idle()
  const sessions = new SessionHistoryService(state, { claude: liveSource(project), codex: liveSource(project), junie: new JunieSessionHistoryService({ home, environment: {} }) }, index)

  assert.equal((await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-title' })).session.title, 'Initial explicit title')
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'Initial' })).pages[0].matches.length, 1)

  // Change explicitTitle in session_metadata.json without touching events.jsonl, then catchUp().
  await writeFile(metadataPath, JSON.stringify({ explicitTitle: 'Renamed explicit title' }))
  const eventsAfter = await stat(eventsPath)
  assert.equal(eventsAfter.size, eventsBefore.size)
  assert.equal(eventsAfter.mtimeMs, eventsBefore.mtimeMs)
  assert.equal(await index.catchUp(project), true)

  const renamed = await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-title' })
  assert.equal(renamed.source, 'index')
  assert.equal(renamed.session.title, 'Renamed explicit title')
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: '' })).pages[0].matches[0].title, 'Renamed explicit title')
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'Renamed' })).pages[0].matches.length, 1)
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'Initial' })).pages[0].matches.length, 0)

  // Overwriting with an explicitTitle of the exact same byte length also refreshes after catchUp().
  await writeFile(metadataPath, JSON.stringify({ explicitTitle: 'Updated explicit title' }))
  assert.equal(await index.catchUp(project), true)
  assert.equal((await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-title' })).session.title, 'Updated explicit title')
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'Updated' })).pages[0].matches.length, 1)
  assert.equal((await sessions.search({ cwd: project, agent: 'junie', query: 'Renamed' })).pages[0].matches.length, 0)

  // A watch event on session_metadata.json refreshes both the index and the live catalog.
  await writeFile(metadataPath, JSON.stringify({ explicitTitle: 'Watched explicit title' }))
  watch.change(sessionsRoot, 'session-junie-title/session_metadata.json')
  await index.idle()
  assert.equal((await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-title' })).session.title, 'Watched explicit title')
  assert.equal(index.logs.get(eventsPath).title, 'Watched explicit title')

  // Removing explicitTitle falls back to summary.json taskName after catchUp().
  await writeFile(metadataPath, JSON.stringify({}))
  assert.equal(await index.catchUp(project), true)
  assert.equal((await sessions.read({ cwd: project, agent: 'junie', sessionId: 'session-junie-title' })).session.title, 'Summary fallback title')
})
