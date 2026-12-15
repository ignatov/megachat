import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import manifest from '../package.json' with { type: 'json' }
import { megachatVersion } from '../src/MegachatBuild.mjs'
import { CentralConfigurationService } from '../src/CentralConfigurationService.mjs'
import { ACP_CONFIG_VARIABLE, acpConfigPath, earlierEntry, entryWithoutTimeLimits, INSTALLED_VARIABLE, installedAgentsPath, install, overlayEntry,
  overlayPath, OVERLAY_VARIABLE, ownOverlayEntry, registryAgent, RELEASE_ENTRY, removeOverlayEntry, stableNodePath, writeEntry,
  writeOverlayEntry } from '../src/MegachatInstall.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const launcher = fileURLToPath(new URL('../bin/megachat.mjs', import.meta.url))
/** The entry that `install` 0.2.0 wrote. */
const earlier = { command: '/opt/homebrew/bin/node', args: ['/Users/me/.npm/_npx/ad3589aca26e8aac/node_modules/megachat/bin/megachat.mjs', 'acp'] }
const entry = { command: '/usr/local/bin/node', args: ['/opt/megachat/bin/megachat.mjs', 'acp'] }
/** The entry that `install` 0.3.0 and 0.4.0 wrote. */
const withoutTimeLimits = { command: 'npx', args: ['-y', 'github:ignatov/megachat#semver:x', 'acp'] }
const air = 'Megachat cannot check the IDE build. Megachat needs an IDE build with the Air support for Megachat'
/** The overlay entry that `install` writes in a checkout of another directory. */
const local = overlayEntry(entry)
const ID = 'acp.registry.megachat-acp'
/** An `installed.json` of Air with the registry agent of Megachat, as Air writes it. */
const installedJson = JSON.stringify({ agents: { [ID]: { agent: { id: 'megachat-acp', name: 'Megachat', version: '0.13.0',
  distribution: { npx: { package: 'github:ignatov/megachat#v0.13.0', args: ['acp'], env: {} } } } } } })
const network = 'Each start of Megachat in the IDE needs the network, because npx asks GitHub for the last release.'
const mode = async path => (await stat(path)).mode & 0o777
const temporary = async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'megachat-install-')))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}

function run(args, env, nodeOptions = [], command = launcher) {
  const child = spawn(process.execPath, [...nodeOptions, command, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  return once(child, 'exit').then(([code]) => ({ code, stdout, stderr }))
}

test('the state guard points the acp.json path of each test to a temporary file', () => {
  assert.ok(process.env[ACP_CONFIG_VARIABLE])
  assert.equal(acpConfigPath(), process.env[ACP_CONFIG_VARIABLE])
  assert.notEqual(acpConfigPath(), join(homedir(), '.jetbrains', 'acp.json'))
  assert.equal(acpConfigPath({}), join(homedir(), '.jetbrains', 'acp.json'))
})

test('the launcher refuses a Node.js older than the engines range with one line', async t => {
  assert.equal(manifest.engines.node, '>=22.19')
  const old = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.18.3' } })")}`
  const result = await run(['status', join(await temporary(t), 'state')], {}, [`--import=${old}`])
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'Megachat needs Node.js 22.19 or later. This Node.js is 22.18.3.\n')
})

test('the stable node path is the first node on PATH that is the running node', async t => {
  const directory = await temporary(t)
  const execPath = join(directory, 'Cellar', 'node', '26.7.0', 'bin', 'node')
  await mkdir(dirname(execPath), { recursive: true })
  await writeFile(execPath, '')
  for (const name of ['other', 'stable', 'second']) await mkdir(join(directory, name))
  await writeFile(join(directory, 'other', 'node'), '')
  await symlink(execPath, join(directory, 'stable', 'node'))
  await symlink(execPath, join(directory, 'second', 'node'))
  const path = ['relative', join(directory, 'missing'), join(directory, 'other'), join(directory, 'stable'), join(directory, 'second')].join(delimiter)
  assert.equal(await stableNodePath({ execPath, path }), join(directory, 'stable', 'node'))
  assert.equal(await stableNodePath({ execPath, path: join(directory, 'other') }), execPath)
})

test('a missing acp.json gets a private file with the one entry', async t => {
  const path = join(await temporary(t), 'jetbrains', 'acp.json')
  assert.deepEqual(await writeEntry(path, entry), { status: 'created' })
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent_servers: { Megachat: entry } })
  assert.equal(await mode(path), 0o600)
})

test('an acp.json without the entry keeps each key, the key order and the mode, and gets a backup', async t => {
  const directory = await temporary(t)
  const path = join(directory, 'acp.json')
  const original = '{"default_mcp_settings":{"a":1},"agent_servers":{"Other":{"command":"/bin/other"}},"z":true}'
  await writeFile(path, original, { mode: 0o640 })
  await chmod(path, 0o640)
  const result = await writeEntry(path, entry, new Date('2026-11-11T09:08:07.654Z'))
  assert.deepEqual(result, { status: 'added', backup: join(directory, 'acp.json.before-megachat-20261111T090807Z') })
  assert.equal(await readFile(result.backup, 'utf8'), original)
  assert.equal(await mode(result.backup), 0o640)
  const written = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(Object.keys(written), ['default_mcp_settings', 'agent_servers', 'z'])
  assert.deepEqual(Object.keys(written.agent_servers), ['Other', 'Megachat'])
  assert.deepEqual(written, { ...JSON.parse(original), agent_servers: { Other: { command: '/bin/other' }, Megachat: entry } })
  assert.equal(await mode(path), 0o640)

  await writeFile(path, '{"z":1}')
  const second = await writeEntry(path, entry, new Date('2026-11-11T09:08:08Z'))
  assert.equal(second.status, 'added')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { z: 1, agent_servers: { Megachat: entry } })
})

test('an equal entry, a different entry and an unreadable file stay unchanged', async t => {
  const directory = await temporary(t)
  const path = join(directory, 'acp.json')
  const cases = [
    [JSON.stringify({ agent_servers: { Megachat: entry } }), { status: 'same' }],
    [JSON.stringify({ agent_servers: { Megachat: { ...entry, application_session: true } } }),
      { status: 'different', existing: { ...entry, application_session: true } }],
    ['{"agent_servers": {', { status: 'unreadable' }],
    ['[]', { status: 'unreadable' }],
    ['{"agent_servers": []}', { status: 'unreadable' }],
  ]
  for (const [text, expected] of cases) {
    await writeFile(path, text)
    assert.deepEqual(await writeEntry(path, entry), expected, text)
    assert.equal(await readFile(path, 'utf8'), text)
  }
  assert.deepEqual(await readdir(directory), ['acp.json'])
})

test('the state guard points the overlay and installed.json paths of each test to temporary files', () => {
  assert.equal(overlayPath(), process.env[OVERLAY_VARIABLE])
  assert.equal(overlayPath({}), process.env[OVERLAY_VARIABLE])
  assert.equal(installedAgentsPath({}), process.env[INSTALLED_VARIABLE])
  assert.ok(!overlayPath().startsWith(join(homedir(), '.jetbrains')))
})

test('installed.json is in the common data directory of the IDE on each platform', () => {
  const saved = process.env[INSTALLED_VARIABLE]
  delete process.env[INSTALLED_VARIABLE]
  try {
    assert.equal(installedAgentsPath({}, 'darwin'), join(homedir(), 'Library', 'Application Support', 'JetBrains', 'acp-agents', 'installed.json'))
    assert.equal(installedAgentsPath({}, 'linux'), join(homedir(), '.local', 'share', 'JetBrains', 'acp-agents', 'installed.json'))
    assert.equal(installedAgentsPath({ XDG_DATA_HOME: '/data' }, 'linux'), join('/data', 'JetBrains', 'acp-agents', 'installed.json'))
    assert.equal(installedAgentsPath({ APPDATA: '/roaming' }, 'win32'), join('/roaming', 'JetBrains', 'acp-agents', 'installed.json'))
  }
  finally { process.env[INSTALLED_VARIABLE] = saved }
})

test('the registry agent is installed only when installed.json has acp.registry.megachat-acp', async t => {
  const path = join(await temporary(t), 'installed.json')
  assert.equal(await registryAgent(path), 'absent')
  await writeFile(path, installedJson)
  assert.equal(await registryAgent(path), 'installed')
  await writeFile(path, JSON.stringify({ agents: { 'acp.megachat': {} } }))
  assert.equal(await registryAgent(path), 'absent')
  await writeFile(path, '{ "agents": ')
  assert.equal(await registryAgent(path), 'unreadable')
})

test('a missing overlay file gets a private file with the one overlay entry', async t => {
  const path = join(await temporary(t), 'jetbrains', 'acp-registry-installed-overlay.json')
  assert.deepEqual(await writeOverlayEntry(path, local), { status: 'created' })
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agents: { [ID]: { agent: { distribution: { local: entry } } } } })
  assert.equal(await mode(path), 0o600)
})

test('an overlay file without the entry keeps each other entry, the key order and the mode, and gets a backup', async t => {
  const directory = await temporary(t)
  const path = join(directory, 'overlay.json')
  const original = JSON.stringify({ agents: { 'acp.registry.claude-acp': { agent: { distribution: { local: { command: 'node', args: ['/x.js'] } } } } }, z: 1 })
  await writeFile(path, original, { mode: 0o640 })
  await chmod(path, 0o640)
  const result = await writeOverlayEntry(path, local, new Date('2026-11-19T09:08:07Z'))
  assert.deepEqual(result, { status: 'added', backup: join(directory, 'overlay.json.before-megachat-20261119T090807Z') })
  assert.equal(await readFile(result.backup, 'utf8'), original)
  const written = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(Object.keys(written), ['agents', 'z'])
  assert.deepEqual(Object.keys(written.agents), ['acp.registry.claude-acp', ID])
  assert.equal(await mode(path), 0o640)
  // The removal takes only this entry away, with its own backup.
  const removed = await removeOverlayEntry(path, new Date('2026-11-19T09:08:08Z'))
  assert.equal(removed.status, 'removed')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), JSON.parse(original))
  assert.equal(await mode(path), 0o640)
})

test('an equal overlay entry, a different entry, a file with comments and an unreadable file stay unchanged, and only an own entry goes', async t => {
  const directory = await temporary(t)
  const path = join(directory, 'overlay.json')
  const other = { agent: { distribution: { local: { command: 'node', args: ['/x.js'], env: { A: '1' } } } } }
  const commented = '{\n  // The local Claude agent.\n  "agents": { "acp.registry.claude-acp": { "agent": { "distribution": { "local": { "command": "node", "args": ["/x.js"], }, }, }, }, },\n}\n'
  const cases = [
    [JSON.stringify({ agents: { [ID]: local } }), { status: 'same' }, { status: 'removed' }],
    [JSON.stringify({ agents: { [ID]: other } }), { status: 'different', existing: other }, { status: 'different', existing: other }],
    // Air accepts comments, but a write of the JSON loses them, so Megachat does not change such a file.
    [commented, { status: 'unreadable' }, { status: 'unreadable' }],
    [`// A checkout of Megachat.\n${JSON.stringify({ agents: { [ID]: local } })}`, { status: 'unreadable' }, { status: 'unreadable' }],
    ['{"agents": {', { status: 'unreadable' }, { status: 'unreadable' }],
    ['{"agents": []}', { status: 'unreadable' }, { status: 'unreadable' }],
  ]
  for (const [text, written, removed] of cases) {
    await writeFile(path, text)
    assert.deepEqual(await writeOverlayEntry(path, local), written, text)
    assert.equal(await readFile(path, 'utf8'), text)
    const result = await removeOverlayEntry(path)
    assert.deepEqual(removed.status === 'removed' ? result.status : result, removed.status === 'removed' ? 'removed' : removed, text)
    if (result.status === 'removed') await rm(result.backup)
    else assert.equal(await readFile(path, 'utf8'), text)
  }
  assert.deepEqual(await readdir(directory), ['overlay.json'])
})

test('an own overlay entry has only agent.distribution.local, and the local command starts bin/megachat.mjs acp with node', () => {
  assert.equal(ownOverlayEntry(local), true)
  assert.equal(ownOverlayEntry({ agent: { distribution: { local: { ...entry, env: {} } } } }), false)
  assert.equal(ownOverlayEntry({ agent: { distribution: { local: entry }, name: 'Megachat' } }), false)
  assert.equal(ownOverlayEntry({ agent: { distribution: { local: { command: 'node', args: ['/x/dist/index.js'] } } } }), false)
})

test('the earlier entry is an entry of install 0.2.0 that starts a copy in an _npx directory with Node.js', () => {
  assert.equal(earlierEntry(earlier), true)
  assert.equal(earlierEntry({ command: '/usr/local/bin/node', args: ['/cache/_npx/0123/node_modules/megachat/bin/megachat.mjs', 'acp'] }), true)
  assert.equal(earlierEntry(entry), false)
  assert.equal(earlierEntry(RELEASE_ENTRY), false)
  assert.equal(earlierEntry({ ...earlier, application_session: true }), false)
  assert.equal(earlierEntry({ ...earlier, args: [...earlier.args, '/tmp/state'] }), false)
  assert.equal(earlierEntry({ command: earlier.command, args: ['/Users/me/src/megachat/bin/megachat.mjs', 'acp'] }), false)
  assert.equal(earlierEntry({ command: earlier.command, args: ['/cache/_npx/0123/node_modules/other/bin/megachat.mjs', 'acp'] }), false)
  assert.equal(earlierEntry({ command: '/usr/bin/env', args: earlier.args }), false)
})

test('the entry without time limits is exactly the npx entry of install 0.3.0 and 0.4.0', () => {
  assert.equal(entryWithoutTimeLimits(withoutTimeLimits), true)
  assert.equal(entryWithoutTimeLimits(RELEASE_ENTRY), false)
  assert.equal(entryWithoutTimeLimits({ ...withoutTimeLimits, env: { HTTPS_PROXY: 'http://proxy.example.com:3128' } }), false)
  assert.equal(entryWithoutTimeLimits({ ...withoutTimeLimits, args: [...withoutTimeLimits.args, '/tmp/state'] }), false)
  assert.equal(entryWithoutTimeLimits(earlier), false)
})

test('git with the env of the npx entry ends a transfer from a server that never answers', { timeout: 60000 }, async t => {
  // The server accepts each connection, reads the request and never answers.
  const sockets = new Set()
  const server = createServer(socket => { sockets.add(socket); socket.on('data', () => {}); socket.on('error', () => {}) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close() })
  // git must not read the configuration or the proxy of the user.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?|all|no)_proxy$/i.test(name) && !/^GIT_/.test(name)))
  const child = spawn('git', ['ls-remote', `http://127.0.0.1:${server.address().port}/megachat.git`], { stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...env, ...RELEASE_ENTRY.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const started = Date.now()
  const exited = once(child, 'exit')
  // The test cannot hang: SIGKILL ends git after 40 seconds.
  const timer = setTimeout(() => child.kill('SIGKILL'), 40000)
  const [code, signal] = await exited
  clearTimeout(timer)
  const seconds = (Date.now() - started) / 1000
  t.diagnostic(`git ended after ${seconds} s`)
  assert.deepEqual([code, signal], [128, null], stderr)
  assert.ok(seconds < 30, `${seconds} s`)
  assert.match(stderr, /Operation too slow/)
})

test('a replaceable entry gets the new entry in its place, and the file gets a backup', async t => {
  const directory = await temporary(t)
  const path = join(directory, 'acp.json')
  const original = JSON.stringify({ agent_servers: { First: { command: '/bin/first' }, Megachat: earlier, Last: { command: '/bin/last' } } })
  await writeFile(path, original, { mode: 0o640 })
  await chmod(path, 0o640)
  const result = await writeEntry(path, RELEASE_ENTRY, new Date('2026-11-11T09:08:07Z'), earlierEntry)
  assert.deepEqual(result, { status: 'replaced', backup: join(directory, 'acp.json.before-megachat-20261111T090807Z'), existing: earlier })
  assert.equal(await readFile(result.backup, 'utf8'), original)
  const written = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(Object.keys(written.agent_servers), ['First', 'Megachat', 'Last'])
  assert.deepEqual(written.agent_servers.Megachat, RELEASE_ENTRY)
  assert.equal(await mode(path), 0o640)
  // Without the rule, the same entry is a different entry.
  await writeFile(path, original)
  assert.deepEqual(await writeEntry(path, RELEASE_ENTRY), { status: 'different', existing: earlier })
  assert.equal(await readFile(path, 'utf8'), original)
})

/** A home with fake Central, Claude Code and Codex commands, so that the checks pass without the real tools. */
async function fakeMachine(directory) {
  const home = join(directory, 'home')
  const tools = join(directory, 'tools')
  const nodes = join(directory, 'nodes')
  for (const path of [join(home, '.local', 'bin'), join(home, '.claude'), tools, nodes]) await mkdir(path, { recursive: true })
  const configuration = { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9/wire/test' }
  await writeFile(join(home, '.local', 'bin', 'central'), `#!/bin/sh\nprintf '%s' '${JSON.stringify({ anthropic: configuration })}'\n`, { mode: 0o755 })
  await writeFile(join(home, '.local', 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 })
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: 'echo test-key', env: { ANTHROPIC_BASE_URL: configuration.baseUrl } }))
  await writeFile(join(tools, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
  await symlink(process.execPath, join(nodes, 'node'))
  return { home, tools, nodes }
}

test('install in a git checkout writes the entry that starts the checkout once, and reports each check', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const path = join(directory, 'acp.json')
  const env = { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path }
  const first = await run(['install', join(directory, 'state')], env)
  const macOS = process.platform === 'darwin'
  assert.equal(first.code, macOS ? 0 : 1, first.stdout + first.stderr)
  assert.doesNotMatch(first.stdout, /test-key/)
  for (const line of [macOS ? 'The platform is macOS.' : `Nobody tested Megachat on ${process.platform}.`,
    'Central gives a valid configuration.', `A Claude child uses Claude Code at ${join(home, '.local', 'bin', 'claude')}.`,
    `A Claude child gets its key from the Central entry in ${join(home, '.claude', 'settings.json')}.`,
    `A Codex child uses Codex at ${join(tools, 'codex')}.`, `Megachat created ${path} with the entry Megachat.`,
    `Next step in Air: select Megachat in the agent list. The entry Megachat in ${path} starts Megachat, and the IDE reads the change itself, with no restart.`,
    `Megachat ${megachatVersion()} runs from ${dirname(dirname(launcher))}.`]) {
    assert.ok(first.stdout.includes(line), `${line}\n${first.stdout}`)
  }
  const lines = first.stdout.trimEnd().split('\n')
  assert.ok(lines.at(-2).startsWith(air), first.stdout)
  assert.ok(!first.stdout.includes(network), first.stdout)
  const expected = { agent_servers: { Megachat: { command: join(nodes, 'node'), args: [launcher, 'acp'] } } }
  const text = await readFile(path, 'utf8')
  assert.deepEqual(JSON.parse(text), expected)
  assert.equal(await mode(path), 0o600)

  const second = await run(['install', join(directory, 'state')], env)
  assert.equal(second.code, first.code, second.stdout + second.stderr)
  assert.ok(second.stdout.includes(`Megachat is installed already: ${path} holds the same entry Megachat.`), second.stdout)
  assert.equal(await readFile(path, 'utf8'), text)
})

test('install names each missing tool, uses the binaries of npm, writes the entry and exits with 1 without Central', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const home = join(directory, 'home')
  await mkdir(home)
  const path = join(directory, 'acp.json')
  // A node_modules/.bin directory of npx or npm does not count, because the IDE does not start Megachat with it.
  const npx = join(directory, '_npx', 'node_modules', '.bin')
  await mkdir(npx, { recursive: true })
  await writeFile(join(npx, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
  const result = await run(['install', join(directory, 'state')], { HOME: home, PATH: [npx, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path })
  assert.equal(result.code, 1, result.stdout + result.stderr)
  for (const line of [`Central is not at ${join(home, '.local', 'bin', 'central')}.`,
    `Claude Code is not at ${join(home, '.local', 'bin', 'claude')}. A Claude child uses the Claude Code that npm installed with Megachat.`,
    'A Claude child gets no key from Central. Run "~/.local/bin/central login"',
    'The command codex is not on the PATH. A Codex child uses the Codex that npm installed with Megachat.']) {
    assert.ok(result.stdout.includes(line), `${line}\n${result.stdout}`)
  }
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).agent_servers.Megachat.args, [launcher, 'acp'])
})

test('install with only Central and the binaries of npm exits with 0, with the pi route for Claude', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, nodes } = await fakeMachine(directory)
  // No Claude Code, no settings of Claude Code and no codex on the PATH: only Central of the user.
  await rm(join(home, '.local', 'bin', 'claude'))
  await rm(join(home, '.claude', 'settings.json'))
  const path = join(directory, 'acp.json')
  const result = await run(['install', join(directory, 'state')], { HOME: home, PATH: [nodes, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path })
  assert.equal(result.code, process.platform === 'darwin' ? 0 : 1, result.stdout + result.stderr)
  for (const line of ['Central gives a valid configuration.',
    `Claude Code is not at ${join(home, '.local', 'bin', 'claude')}. A Claude child uses the Claude Code that npm installed with Megachat.`,
    `A Claude child gets its key from the pi route of Central, because ${join(home, '.claude', 'settings.json')} has no valid Central entry.`,
    'Run "~/.local/bin/central add claude-code"',
    'The command codex is not on the PATH. A Codex child uses the Codex that npm installed with Megachat.']) {
    assert.ok(result.stdout.includes(line), `${line}\n${result.stdout}`)
  }
  // The fallback writes no log line with the frames of the stack: install prints its own plain line.
  assert.equal(result.stderr, '')
})

test('install with a key helper of Central that fails prints one plain line with no hint to run central add claude-code', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, nodes } = await fakeMachine(directory)
  const settings = join(home, '.claude', 'settings.json')
  await writeFile(settings, JSON.stringify({ apiKeyHelper: 'exit 3', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/wire/test' } }))
  const result = await run(['install', join(directory, 'state')], { HOME: home, PATH: [nodes, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: join(directory, 'acp.json') })
  assert.ok(result.stdout.includes(`A Claude child gets its key from the pi route of Central, because the key helper of the Central entry in ${settings} failed or did not end in 60 seconds.`), result.stdout)
  assert.ok(!result.stdout.includes('central add claude-code'), result.stdout)
  assert.equal(result.stderr, '')
})

/** Runs install in this process with the Central of [fakeMachine] and the platform binaries [binaries]. */
async function installWith(t, directory, { binaries, claude = true, settings = true, helper, keyHelperTimeout }) {
  const { home } = await fakeMachine(directory)
  if (!claude) await rm(join(home, '.local', 'bin', 'claude'))
  if (!settings) await rm(join(home, '.claude', 'settings.json'))
  if (helper) await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: helper, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/wire/test' } }))
  const environment = { HOME: home, PATH: ['/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: join(directory, 'acp.json') }
  // The test names each path, so install does not read the home of the user.
  const configuration = new CentralConfigurationService({ central: join(home, '.local', 'bin', 'central'), claude: join(home, '.local', 'bin', 'claude'),
    settings: join(home, '.claude', 'settings.json'), environment, keyHelperTimeout })
  t.mock.method(process.stderr, 'write', () => true)
  const lines = []
  const code = await install({ environment, platform: 'darwin', print: line => lines.push(line), configuration, binaries })
  return { code, text: lines.join('\n'), settings: join(home, '.claude', 'settings.json') }
}

test('install says when no binary of an agent is available, and exits with 1 when no child agent is ready', { timeout: 60000 }, async t => {
  const none = await installWith(t, await temporary(t), { binaries: {}, claude: false })
  assert.ok(none.text.includes('No Claude Code is available for a Claude child.'), none.text)
  assert.ok(none.text.includes('No Codex is available for a Codex child.'), none.text)
  assert.equal(none.code, 1, none.text)
  // Without the Central entry of Claude Code, the pi route of Central gives the key, so Claude is ready.
  const pi = await installWith(t, await temporary(t), { binaries: { claude: '/npm/claude' }, settings: false })
  assert.ok(pi.text.includes(`A Claude child gets its key from the pi route of Central, because ${pi.settings} has no valid Central entry.`), pi.text)
  assert.ok(pi.text.includes('Run "~/.local/bin/central add claude-code"'), pi.text)
  assert.equal(pi.code, 0, pi.text)
  // The Central entry is there, but its key helper does not end in the time limit: no hint to run central add claude-code.
  const slow = await installWith(t, await temporary(t), { binaries: { claude: '/npm/claude' }, helper: 'exec sleep 5', keyHelperTimeout: 200 })
  assert.ok(slow.text.includes(`A Claude child gets its key from the pi route of Central, because the key helper of the Central entry in ${slow.settings} failed or did not end in 0.2 seconds.`), slow.text)
  assert.ok(!slow.text.includes('central add claude-code'), slow.text)
  assert.equal(slow.code, 0, slow.text)
  // The binary of npm and the Central entry make Claude ready.
  const claude = await installWith(t, await temporary(t), { binaries: { claude: '/npm/claude' }, claude: false })
  assert.ok(claude.text.includes('A Claude child uses the Claude Code that npm installed with Megachat.'), claude.text)
  assert.equal(claude.code, 0, claude.text)
})

test('install keeps a different entry and prints both entries', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const path = join(directory, 'acp.json')
  const other = { command: '/opt/homebrew/bin/node', args: ['/Users/me/src/megachat/src/main.mjs', 'acp'], application_session: true }
  const text = JSON.stringify({ agent_servers: { Megachat: other } })
  await writeFile(path, text)
  const result = await run(['install', join(directory, 'state')], { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path })
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.ok(result.stdout.includes(`"Megachat": ${JSON.stringify(other)}`), result.stdout)
  assert.ok(result.stdout.includes(`"Megachat": ${JSON.stringify({ command: join(nodes, 'node'), args: [launcher, 'acp'] })}`), result.stdout)
  assert.match(result.stdout, /remove the entry Megachat/)
  assert.equal(await readFile(path, 'utf8'), text)

  await writeFile(path, '{ "agent_servers": ')
  const unreadable = await run(['install', join(directory, 'state')], { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path })
  assert.equal(unreadable.code, 1)
  assert.ok(unreadable.stdout.includes(`"Megachat": ${JSON.stringify({ command: join(nodes, 'node'), args: [launcher, 'acp'] })}`), unreadable.stdout)
  assert.equal(await readFile(path, 'utf8'), '{ "agent_servers": ')
})

/** A copy of the files of the package without `.git`, as npx installs it. It uses the dependencies of this checkout. */
async function releaseCopy(directory) {
  const copy = join(directory, 'copy')
  for (const name of ['package.json', 'bin', 'src', 'resources']) await cp(join(root, name), join(copy, name), { recursive: true })
  await symlink(join(root, 'node_modules'), join(copy, 'node_modules'))
  return copy
}

test('install in a checkout after the release tag gives the version with the count of commits and the commit', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const copy = await releaseCopy(directory)
  const git = (...args) => execFileSync('git', ['-C', copy, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
  await writeFile(join(copy, 'package.json'), `${JSON.stringify({ ...manifest, version: '0.3.0' }, null, 2)}\n`)
  git('init', '-q')
  git('add', 'package.json', 'bin', 'src', 'resources')
  git('commit', '-q', '-m', 'Megachat has the version 0.3.0')
  git('tag', 'v0.3.0')
  for (const text of ['First', 'Second']) {
    await writeFile(join(copy, 'notes.txt'), `${text}\n`)
    git('add', 'notes.txt')
    git('commit', '-q', '-m', text)
  }
  const commit = git('rev-parse', '--short=7', 'HEAD')
  const path = join(directory, 'acp.json')
  const result = await run(['install', join(directory, 'state')], { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path },
    [], join(copy, 'bin', 'megachat.mjs'))
  assert.equal(result.code, process.platform === 'darwin' ? 0 : 1, result.stdout + result.stderr)
  assert.match(commit, /^[0-9a-f]{7}$/)
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), `Megachat 0.3.0+2.g${commit} runs from ${copy}.`)
})

test('install in a copy without .git writes the npx entry of the last release, and replaces the earlier entry', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const copy = await releaseCopy(directory)
  const path = join(directory, 'acp.json')
  const env = { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path }
  const install = () => run(['install', join(directory, 'state')], env, [], join(copy, 'bin', 'megachat.mjs'))
  const ide = 'The IDE starts Megachat with npx and with its own Node.js, not with the Node.js of this terminal.'
  const last = `This install ran Megachat ${manifest.version} from ${copy}. The IDE uses a copy of its own in its npm cache.`
  const failed = 'The install has a failed check, so it exits with the code 1. Read the lines above, repair the first problem, then run the install line again.'
  const macOS = process.platform === 'darwin'

  const first = await install()
  assert.equal(first.code, macOS ? 0 : 1, first.stdout + first.stderr)
  assert.equal(await readFile(path, 'utf8'), `${JSON.stringify({ agent_servers: { Megachat: { command: 'npx',
    args: ['-y', 'github:ignatov/megachat#semver:x', 'acp'], env: { GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '20' } } } }, null, 2)}\n`)
  assert.ok(first.stdout.includes(`Megachat created ${path} with the entry Megachat.`), first.stdout)
  // The lines about the IDE build, the network and npx come before the last line, in this order.
  const lines = first.stdout.trimEnd().split('\n')
  assert.ok(lines.at(-4).startsWith(air), first.stdout)
  assert.ok(lines.at(-3).startsWith(network), first.stdout)
  assert.ok(lines.at(-2).startsWith(ide), first.stdout)
  assert.equal(lines.at(-1), last)

  const second = await install()
  assert.ok(second.stdout.includes(`Megachat is installed already: ${path} holds the same entry Megachat.`), second.stdout)

  await writeFile(path, JSON.stringify({ agent_servers: { Megachat: earlier } }))
  const replaced = await install()
  assert.equal(replaced.code, first.code, replaced.stdout + replaced.stderr)
  const backup = (await readdir(directory)).find(name => name.startsWith('acp.json.before-megachat-'))
  assert.ok(replaced.stdout.includes(`Megachat replaced the earlier entry Megachat in ${path}. That entry started an installed copy with Node.js. The earlier file is in ${join(directory, backup)}.`), replaced.stdout)
  assert.ok(replaced.stdout.includes(`"Megachat": ${JSON.stringify(earlier)}`), replaced.stdout)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent_servers: { Megachat: RELEASE_ENTRY } })
  assert.deepEqual(JSON.parse(await readFile(join(directory, backup), 'utf8')), { agent_servers: { Megachat: earlier } })
  await rm(join(directory, backup))

  // The entry of install 0.3.0 and 0.4.0 gets the time limits in its place, and the file keeps its mode.
  const withoutLimits = JSON.stringify({ agent_servers: { First: { command: '/bin/first' }, Megachat: withoutTimeLimits, Last: { command: '/bin/last' } } })
  await writeFile(path, withoutLimits)
  await chmod(path, 0o640)
  const updated = await install()
  assert.equal(updated.code, first.code, updated.stdout + updated.stderr)
  const updatedBackup = (await readdir(directory)).find(name => name.startsWith('acp.json.before-megachat-'))
  assert.ok(updated.stdout.includes(`Megachat replaced the earlier entry Megachat in ${path}. That entry of Megachat 0.3.0 or 0.4.0 had no time limits of git for a stalled network. The earlier file is in ${join(directory, updatedBackup)}.`), updated.stdout)
  assert.ok(updated.stdout.includes(`"Megachat": ${JSON.stringify(withoutTimeLimits)}`), updated.stdout)
  assert.equal(await readFile(join(directory, updatedBackup), 'utf8'), withoutLimits)
  const written = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(Object.keys(written.agent_servers), ['First', 'Megachat', 'Last'])
  assert.deepEqual(written.agent_servers.Megachat, RELEASE_ENTRY)
  assert.equal(await mode(path), 0o640)
  assert.ok(updated.stdout.includes(ide), updated.stdout)

  // An env of the user makes it a different entry.
  const proxy = JSON.stringify({ agent_servers: { Megachat: { ...withoutTimeLimits, env: { HTTPS_PROXY: 'http://proxy.example.com:3128' } } } })
  await writeFile(path, proxy)
  const kept = await install()
  assert.equal(kept.code, 1, kept.stdout + kept.stderr)
  assert.equal(await readFile(path, 'utf8'), proxy)

  // The entry of a checkout is a different entry: a developer uses it on purpose.
  const checkout = JSON.stringify({ agent_servers: { Megachat: { command: '/opt/homebrew/bin/node', args: ['/Users/me/src/megachat/bin/megachat.mjs', 'acp'] } } })
  await writeFile(path, checkout)
  const different = await install()
  assert.equal(different.code, 1)
  assert.ok(different.stdout.includes(`"Megachat": ${JSON.stringify(RELEASE_ENTRY)}`), different.stdout)
  assert.ok(!different.stdout.includes(ide), different.stdout)
  assert.ok(!different.stdout.includes(network), different.stdout)
  assert.ok(different.stdout.includes(air), different.stdout)
  // The install exits with 1, so its last line names the reason, and the line about the copy comes before it.
  assert.equal(different.stdout.trimEnd().split('\n').at(-1), failed)
  assert.equal(different.stdout.trimEnd().split('\n').at(-2), last)
  assert.equal(await readFile(path, 'utf8'), checkout)
})

test('with the registry agent, install in a checkout writes the overlay entry, removes its acp.json entry and names the case in one line', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const path = join(directory, 'acp.json')
  const overlay = join(directory, 'jetbrains', 'acp-registry-installed-overlay.json')
  const installed = join(directory, 'installed.json')
  await writeFile(installed, installedJson)
  const acp = JSON.stringify({ agent_servers: { Other: { command: '/bin/other' }, Megachat: { command: join(nodes, 'node'), args: [launcher, 'acp'] } } })
  await writeFile(path, acp)
  const env = { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path, [OVERLAY_VARIABLE]: overlay, [INSTALLED_VARIABLE]: installed }
  const first = await run(['install', join(directory, 'state')], env)
  assert.equal(first.code, process.platform === 'darwin' ? 0 : 1, first.stdout + first.stderr)
  const backup = (await readdir(directory)).find(name => name.startsWith('acp.json.before-megachat-'))
  assert.ok(first.stdout.includes(`Megachat created ${overlay} with the overlay entry of the registry agent Megachat.`), first.stdout)
  const lines = first.stdout.trimEnd().split('\n')
  assert.equal(lines.at(-3), `Next step in Air: open the Megachat row. Air has Megachat from the registry already, and the overlay entry in ${overlay} starts this checkout for it. Its name in Air ends with [*]. Megachat removed its earlier entry Megachat from ${path}. The backup is ${join(directory, backup)}.`)
  assert.ok(lines.at(-2).startsWith(air), first.stdout)
  assert.deepEqual(JSON.parse(await readFile(overlay, 'utf8')), { agents: { [ID]: overlayEntry({ command: join(nodes, 'node'), args: [launcher, 'acp'] }) } })
  assert.equal(await mode(overlay), 0o600)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent_servers: { Other: { command: '/bin/other' } } })
  assert.equal(await readFile(join(directory, backup), 'utf8'), acp)

  // An overlay file with comments stays, and the acp.json entry stays too, so the checkout keeps a start.
  await writeFile(path, acp)
  await rm(join(directory, backup))
  const commented = '// The overlay of a developer.\n{ "agents": {} }\n'
  await writeFile(overlay, commented)
  const refused = await run(['install', join(directory, 'state')], env)
  assert.equal(refused.code, 1, refused.stdout + refused.stderr)
  assert.ok(refused.stdout.includes(`Megachat cannot read ${overlay} as JSON`), refused.stdout)
  assert.ok(refused.stdout.includes(`Next step: Megachat did not put its start in place in ${overlay}.`), refused.stdout)
  assert.equal(await readFile(overlay, 'utf8'), commented)
  assert.equal(await readFile(path, 'utf8'), acp)
})

test('with the registry agent, install in a copy without .git writes no entry, removes its own entry and keeps an entry of the user', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const copy = await releaseCopy(directory)
  const path = join(directory, 'acp.json')
  const installed = join(directory, 'installed.json')
  await writeFile(installed, installedJson)
  const env = { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path, [INSTALLED_VARIABLE]: installed,
    [OVERLAY_VARIABLE]: join(directory, 'overlay.json') }
  const install = () => run(['install', join(directory, 'state')], env, [], join(copy, 'bin', 'megachat.mjs'))
  const summary = 'Next step in Air: open the Megachat row. Air has Megachat from the registry already, so the install writes no entry to acp.json.'

  const first = await install()
  assert.equal(first.code, process.platform === 'darwin' ? 0 : 1, first.stdout + first.stderr)
  assert.deepEqual((await readdir(directory)).filter(name => ['acp.json', 'overlay.json'].includes(name)), [])
  const lines = first.stdout.trimEnd().split('\n')
  assert.equal(lines.at(-3), summary)
  assert.ok(lines.at(-2).startsWith(air), first.stdout)
  assert.ok(!first.stdout.includes(network), first.stdout)

  const original = JSON.stringify({ agent_servers: { First: { command: '/bin/first' }, Megachat: RELEASE_ENTRY } })
  await writeFile(path, original)
  const removed = await install()
  const backup = (await readdir(directory)).find(name => name.startsWith('acp.json.before-megachat-'))
  assert.ok(removed.stdout.includes(`${summary} Megachat removed its earlier entry Megachat from ${path}. The backup is ${join(directory, backup)}.`), removed.stdout)
  assert.equal(await readFile(join(directory, backup), 'utf8'), original)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent_servers: { First: { command: '/bin/first' } } })

  const proxy = JSON.stringify({ agent_servers: { Megachat: { ...withoutTimeLimits, env: { HTTPS_PROXY: 'http://proxy.example.com:3128' } } } })
  await writeFile(path, proxy)
  const kept = await install()
  assert.equal(kept.code, first.code, kept.stdout + kept.stderr)
  assert.ok(kept.stdout.includes(`${path} holds an entry Megachat that Megachat did not write, so it stays.`), kept.stdout)
  assert.equal(await readFile(path, 'utf8'), proxy)
})

test('the launcher prints the reason when Megachat fails to load, and a failed install prints its error', async t => {
  const directory = await temporary(t)
  const copy = await releaseCopy(directory)
  await writeFile(join(copy, 'src', 'main.mjs'), "throw new Error('broken copy')\n")
  const result = await run(['status', join(directory, 'state')], {}, [], join(copy, 'bin', 'megachat.mjs'))
  assert.equal(result.code, 1)
  assert.match(result.stderr, /Megachat could not start on Node\.js .*rm -rf ~\/\.npm\/_npx.*broken copy/s)
})

test('install passes with Air CLI 3.x alongside the Central rename stub and with Air CLI 3.x alone', { timeout: 60000 }, async t => {
  const directory = await temporary(t)
  const { home, tools, nodes } = await fakeMachine(directory)
  const configuration = { apiKey: 'air-key', baseUrl: 'http://127.0.0.1:9/wire/air-test' }
  const air = join(home, '.local', 'bin', 'air')
  await writeFile(air, `#!/bin/sh
case "$1" in
  --version) echo "air 3.2.0" ;;
  agents) [ "$2 $3" = "run pi" ] && printf '%s' '${JSON.stringify({ anthropic: configuration })}' && exit 0; exit 2 ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  // Replace central with the Air 3.x rename stub.
  await writeFile(join(home, '.local', 'bin', 'central'), '#!/bin/sh\necho "Central CLI has been renamed to Air CLI." >&2\nexit 2\n', { mode: 0o755 })
  const path = join(directory, 'acp.json')
  const env = { HOME: home, PATH: [nodes, tools, '/usr/bin', '/bin'].join(delimiter), [ACP_CONFIG_VARIABLE]: path }
  const withStub = await run(['install', join(directory, 'state')], env)
  assert.equal(withStub.code, process.platform === 'darwin' ? 0 : 1, withStub.stdout + withStub.stderr)
  assert.ok(withStub.stdout.includes('Central gives a valid configuration.'), withStub.stdout)
  // Remove central completely: Air CLI 3.x alone still passes.
  await rm(join(home, '.local', 'bin', 'central'))
  const airOnly = await run(['install', join(directory, 'state')], env)
  assert.equal(airOnly.code, process.platform === 'darwin' ? 0 : 1, airOnly.stdout + airOnly.stderr)
  assert.ok(airOnly.stdout.includes('Central gives a valid configuration.'), airOnly.stdout)
})
