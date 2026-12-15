import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { inspect } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import manifest from '../package.json' with { type: 'json' }
import { agentCommand, CentralConfigurationService, CLAUDE_ACP_VARIABLE, CODEX_ACP_VARIABLE, findJunie, JUNIE_PATH_VARIABLE, JUNIE_VARIABLE,
  KEY_HELPER_TIMEOUT_MS, parseCliVersion } from '../src/CentralConfigurationService.mjs'
import { daemonBuild, megachatVersion, needsReplacement } from '../src/MegachatBuild.mjs'
import { message } from '../src/messages.mjs'
import { redactSecrets } from '../src/SessionText.mjs'
import { buildVersion, sourceBuildId } from '../src/sourceBuildId.mjs'
import { stopDaemon } from './stop-daemon.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

test('an agent command is a JSON array, a JSON object or one path', () => {
  assert.equal(agentCommand(undefined), undefined)
  assert.equal(agentCommand('  '), undefined)
  assert.deepEqual(agentCommand('/opt/air/claude-agent-acp'), { command: '/opt/air/claude-agent-acp', args: [], env: {} })
  assert.deepEqual(agentCommand('["/air/npx","--no","--","@agentclientprotocol/codex-acp"]'),
    { command: '/air/npx', args: ['--no', '--', '@agentclientprotocol/codex-acp'], env: {} })
  assert.deepEqual(agentCommand('{"command":"/air/npx","args":["--no"],"env":{"A":"1"},"cwd":"/air/codex"}'),
    { command: '/air/npx', args: ['--no'], env: { A: '1' }, cwd: '/air/codex' })
  assert.throws(() => agentCommand('[]'), { code: 'agentCommand' })
  assert.throws(() => agentCommand('{"command":"x","args":[1]}'), { code: 'agentCommand' })
})

test('Codex runs through Central with the passed command and the node of Megachat on PATH', async () => {
  const passed = '["/air/npx","--no","--","@agentclientprotocol/codex-acp"]'
  const configuration = new CentralConfigurationService({ central: '/central', environment: { PATH: '/usr/bin', [CODEX_ACP_VARIABLE]: passed } })
  const launch = await configuration.childLaunch('codex')
  assert.equal(launch.command, '/central')
  assert.equal(launch.env[CODEX_ACP_VARIABLE], passed)
  const path = launch.env.PATH.split(delimiter)
  assert.match(path[0], /bin\/?$/)
  assert.equal(path[1], dirname(process.execPath))
  assert.equal(path.at(-1), '/usr/bin')
})

test('Claude runs the passed command and keeps its cwd and environment under the Central environment', async () => {
  const configuration = new CentralConfigurationService({ environment: {
    PATH: '/usr/bin', [CLAUDE_ACP_VARIABLE]: '{"command":"/air/claude-agent-acp","env":{"AGENT":"1","ANTHROPIC_API_KEY":"agent"}}',
  } })
  configuration.childEnvironment = async () => ({ ...configuration.baseEnvironment(), ANTHROPIC_API_KEY: 'central' })
  const launch = await configuration.childLaunch('claude')
  assert.equal(launch.command, '/air/claude-agent-acp')
  assert.deepEqual(launch.args, [])
  assert.equal(launch.env.AGENT, '1')
  assert.equal(launch.env.ANTHROPIC_API_KEY, 'central')
})

test('without a passed command Claude runs the development install', async () => {
  const configuration = new CentralConfigurationService({ environment: { PATH: '/usr/bin' } })
  configuration.childEnvironment = async () => configuration.baseEnvironment()
  const launch = await configuration.childLaunch('claude')
  assert.equal(launch.command, process.execPath)
  assert.match(launch.args[0], /node_modules\/@agentclientprotocol\/claude-agent-acp\/dist\/index\.js$/)
  assert.ok(existsSync(launch.args[0]), launch.args[0])
})

/** A copy of the files that an install of the package holds, without `.git`. */
async function packageCopy(t) {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-copy-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const name of ['package.json', 'bin', 'src', 'resources']) await cp(join(root, name), join(directory, name), { recursive: true })
  return directory
}

test('a git checkout has the build id dev, so a pull keeps its daemon', async t => {
  const directory = await packageCopy(t)
  await mkdir(join(directory, '.git'))
  assert.equal(sourceBuildId(directory), 'dev')
  await rm(join(directory, '.git'), { recursive: true })
  // A worktree of git has a `.git` file.
  await writeFile(join(directory, '.git'), 'gitdir: /elsewhere\n')
  assert.equal(sourceBuildId(directory), 'dev')
})

test('a copy without .git has a stable build id, and a changed file changes it', async t => {
  const directory = await packageCopy(t)
  const id = sourceBuildId(directory)
  assert.match(id, new RegExp(`^${manifest.version.replaceAll('.', '\\.')}-[0-9a-f]{16}$`))
  assert.equal(sourceBuildId(directory), id)
  assert.equal(sourceBuildId(await packageCopy(t)), id)
  await writeFile(join(directory, 'src', 'main.mjs'), '// A change.\n', { flag: 'a' })
  const changed = sourceBuildId(directory)
  assert.notEqual(changed, id)
  await writeFile(join(directory, 'resources', 'instructions.md'), 'A change.\n', { flag: 'a' })
  assert.notEqual(sourceBuildId(directory), changed)
})

/** Runs git in [directory] without the configuration of the user, and returns its output without the line end. */
function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
}

/** A temporary git repository with the version 0.3.0 in `package.json`, one commit and no tag. */
async function versionRepository(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'megachat-version-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'package.json'), `${JSON.stringify({ name: 'megachat', version: '0.3.0' })}\n`)
  git(directory, 'init', '-q')
  git(directory, 'add', 'package.json')
  git(directory, 'commit', '-q', '-m', 'The first commit')
  return directory
}

/** A stand-in `git` in a new directory. It writes a file `started` next to it, then runs [body]. */
async function fakeGit(t, body) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'megachat-git-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'git'), `#!/bin/sh\nPATH=/usr/bin:/bin\ntouch "${join(directory, 'started')}"\n${body}\n`, { mode: 0o755 })
  return { path: directory, started: () => existsSync(join(directory, 'started')) }
}

test('a git checkout adds the commits after the release tag to the version as SemVer build metadata', async t => {
  const directory = await versionRepository(t)
  git(directory, 'tag', 'v0.3.0')
  assert.equal(buildVersion(directory), '0.3.0')
  for (const text of ['First', 'Second']) {
    await writeFile(join(directory, 'notes.txt'), `${text}\n`)
    git(directory, 'add', 'notes.txt')
    git(directory, 'commit', '-q', '-m', text)
  }
  const commit = git(directory, 'rev-parse', '--short=7', 'HEAD')
  assert.match(commit, /^[0-9a-f]{7}$/)
  assert.equal(buildVersion(directory), `0.3.0+2.g${commit}`)
  // The variables of an outer git command do not select another repository.
  const other = await versionRepository(t)
  assert.equal(buildVersion(directory, { environment: { ...process.env, GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other } }), `0.3.0+2.g${commit}`)

  await writeFile(join(directory, 'notes.txt'), 'A change.\n')
  assert.equal(buildVersion(directory), `0.3.0+2.g${commit}.dirty`)
  git(directory, 'checkout', '-q', '--', 'notes.txt')

  // The commit that sets the next version, before its release tag.
  await writeFile(join(directory, 'package.json'), `${JSON.stringify({ name: 'megachat', version: '0.4.0' })}\n`)
  git(directory, 'commit', '-q', '-a', '-m', 'Megachat has the version 0.4.0')
  assert.equal(buildVersion(directory), `0.4.0+g${git(directory, 'rev-parse', '--short=7', 'HEAD')}`)
})

test('a copy without .git gives the version of package.json and starts no git command', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-version-copy-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'package.json'), `${JSON.stringify({ name: 'megachat', version: '0.3.0' })}\n`)
  const fake = await fakeGit(t, 'exit 1')
  assert.equal(buildVersion(directory, { environment: { PATH: fake.path } }), '0.3.0')
  assert.equal(fake.started(), false)
  // The same stand-in runs for a root with `.git`.
  await mkdir(join(directory, '.git'))
  assert.equal(buildVersion(directory, { environment: { PATH: fake.path } }), '0.3.0+dev')
  assert.equal(fake.started(), true)
})

test('a git checkout gives the version with +dev when git fails or gives no answer in 2 seconds', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-version-dev-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'package.json'), `${JSON.stringify({ name: 'megachat', version: '0.3.0' })}\n`)
  await writeFile(join(directory, '.git'), 'gitdir: /elsewhere\n')
  assert.equal(buildVersion(directory), '0.3.0+dev')

  const fake = await fakeGit(t, 'exec sleep 10')
  const started = Date.now()
  assert.equal(buildVersion(directory, { environment: { PATH: fake.path } }), '0.3.0+dev')
  const elapsed = Date.now() - started
  // Do not assert `fake.started()` here. Git has the time limit from its spawn. Under load the shell can need more than
  // 2 seconds to run `touch`, and the limit then kills it before the marker file exists. A run of 2 seconds or more with
  // the answer `+dev` shows that the stand-in did not exit and that the limit stopped it. A missing git would answer at once.
  assert.ok(elapsed >= 1900 && elapsed < 8000, `${elapsed} ms`)
})

test('status gives the version of the running daemon after the key running', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-status-'))
  t.after(async () => {
    try { await stopDaemon(directory) }
    finally { await rm(directory, { force: true, recursive: true }) }
  })
  const main = (...args) => {
    const child = spawn(process.execPath, [join(root, 'src', 'main.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    return once(child, 'exit').then(([code]) => ({ code, stdout, stderr }))
  }
  const started = await main('start', directory)
  assert.equal(started.code, 0, started.stderr)
  const status = await main('status', directory)
  assert.equal(status.code, 0, status.stderr)
  const line = JSON.parse(status.stdout)
  assert.deepEqual(Object.keys(line), ['running', 'version', 'current', 'children'])
  assert.equal(line.version, megachatVersion())

  // A daemon of an earlier build gives no version in /health.
  const earlier = await mkdtemp(join(tmpdir(), 'megachat-status-earlier-'))
  t.after(() => rm(earlier, { force: true, recursive: true }))
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(request.url === '/health' ? { version: 1, pid: process.pid } : { current: null, runs: {} }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  await mkdir(join(earlier, 'daemon'))
  await writeFile(join(earlier, 'daemon', 'connection.json'), JSON.stringify({ version: 1, pid: process.pid, port: server.address().port, token: 'a'.repeat(64) }))
  const old = await main('status', earlier)
  assert.equal(old.code, 0, old.stderr)
  assert.equal(old.stdout, '{"running":true,"current":null,"children":[]}\n')

  // A daemon with the notice of a new release.
  const notified = await mkdtemp(join(tmpdir(), 'megachat-status-update-'))
  t.after(() => rm(notified, { force: true, recursive: true }))
  const update = { available: '0.5.0', notice: 'A new release is available: 0.4.0 → 0.5.0' }
  const newer = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(request.url === '/health' ? { version: 1, pid: process.pid, megachatVersion: '0.4.0', update } : { current: null, runs: {} }))
  })
  newer.listen(0, '127.0.0.1')
  await once(newer, 'listening')
  t.after(() => newer.close())
  await mkdir(join(notified, 'daemon'))
  await writeFile(join(notified, 'daemon', 'connection.json'), JSON.stringify({ version: 1, pid: process.pid, port: newer.address().port, token: 'a'.repeat(64) }))
  const current = await main('status', notified)
  assert.equal(current.code, 0, current.stderr)
  assert.equal(current.stdout, '{"running":true,"version":"0.4.0","update":"A new release is available: 0.4.0 → 0.5.0","current":null,"children":[]}\n')
})

test('a client replaces a daemon of another build or other agent commands', () => {
  const commands = { [CLAUDE_ACP_VARIABLE]: '/a' }
  const build = daemonBuild(commands)
  assert.match(build, /^dev\+[0-9a-f]{12}$/)
  assert.notEqual(daemonBuild({ [CLAUDE_ACP_VARIABLE]: '/b' }), build)
  assert.equal(needsReplacement(build, build, commands), false)
  assert.equal(needsReplacement('0.1.0-abc+123', build, commands), true)
  assert.equal(needsReplacement(daemonBuild({ [CLAUDE_ACP_VARIABLE]: '/b' }), build, commands), true)
  assert.equal(needsReplacement(daemonBuild({ [CODEX_ACP_VARIABLE]: '/b' }), build, commands), true)
  // A source checkout keeps the daemon of an earlier prototype, a bundle replaces it.
  assert.equal(needsReplacement(undefined, build, commands), false)
  assert.equal(needsReplacement(undefined, '0.1.0-abc+123', commands), true)
})

test('a client that passes no agent command keeps a daemon of its own build', () => {
  const own = daemonBuild({})
  const daemon = daemonBuild({ [CLAUDE_ACP_VARIABLE]: '/a' })
  assert.notEqual(daemon, own)
  assert.equal(needsReplacement(daemon, own, {}), false)
  // The other direction replaces: the client has agents that the daemon does not start.
  assert.equal(needsReplacement(own, daemon, { [CLAUDE_ACP_VARIABLE]: '/a' }), true)
  // A daemon of another build goes also without commands. The digest of the commands follows the last plus sign.
  assert.equal(needsReplacement('0.1.0-abc+123456789abc', own, {}), true)
  assert.equal(needsReplacement('0.1.0+build-abc+123456789abc', '0.1.0+build-abc+000000000000', {}), false)
})

test('the environment of a Claude child has the Central configuration and no background tasks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-settings-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  // The test has its own settings file and Central command. It must not read the settings of the user, run the key
  // command of the user, or start the Central of the user.
  const settings = join(directory, 'settings.json')
  const central = join(directory, 'missing-central')
  await writeFile(settings, JSON.stringify({ apiKeyHelper: 'echo test-key', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/wire/test' } }))
  // An executable Claude Code of the user goes to the agent in CLAUDE_CODE_EXECUTABLE.
  const claude = join(directory, 'claude')
  await writeFile(claude, '#!/bin/sh\n', { mode: 0o755 })
  // The environment of the daemon, as a terminal of the user gives it, with variables of Megachat, of another route
  // of Claude Code, of the Claude Code session that started the daemon, and of Codex.
  const daemon = { PATH: '/usr/bin', HOME: directory, HTTPS_PROXY: 'http://proxy.test:3128', NODE_EXTRA_CA_CERTS: '/ca.pem',
    MEGACHAT_HOME: '/state', MEGACHAT_ACP_CONFIG: '/acp.json', ANTHROPIC_AUTH_TOKEN: 'user-token', ANTHROPIC_API_KEY: 'user-key',
    ANTHROPIC_BASE_URL: 'https://gateway.test', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli',
    ANTHROPIC_MODEL: 'user-model', CLAUDE_CONFIG_DIR: join(directory, 'claude-config'), CODEX_HOME: '/codex', OPENAI_API_KEY: 'openai' }
  const configuration = new CentralConfigurationService({ settings, central, claude, environment: daemon })
  const environment = await configuration.childEnvironment()
  assert.equal(environment.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1')
  assert.equal(environment.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, 'false')
  // A child is like Claude Code in a terminal: no variable that turns off the traffic that a terminal session sends.
  assert.equal('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' in environment, false)
  // Each variable of the user goes to the child, also a configuration of Claude Code, a proxy and a variable of Codex.
  for (const name of ['HOME', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'ANTHROPIC_MODEL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENAI_API_KEY'])
    assert.equal(environment[name], daemon[name], name)
  // No variable of Megachat, no other route or key of Claude Code, and no mark of the session that started the daemon.
  for (const name of ['MEGACHAT_HOME', 'MEGACHAT_ACP_CONFIG', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'])
    assert.equal(name in environment, false, name)
  // A Codex child and the Codex history get the same variables of the user, and no variable of Claude Code.
  const codex = [(await configuration.childLaunch('codex')).env, configuration.codexAppServerLaunch().env]
  for (const env of codex) {
    for (const name of ['HOME', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'CODEX_HOME', 'OPENAI_API_KEY']) assert.equal(env[name], daemon[name], name)
    assert.deepEqual(Object.keys(env).filter(name => /^(ANTHROPIC_|CLAUDE)/.test(name) || (name.startsWith('MEGACHAT_') && name !== 'MEGACHAT_CODEX_ARGS')), [])
  }
  assert.equal(environment.ANTHROPIC_API_KEY, 'test-key')
  assert.equal(environment.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/wire/test')
  assert.equal(environment.CLAUDE_CODE_EXECUTABLE, claude)
  assert.equal(environment.PATH.split(delimiter)[0], dirname(process.execPath))
  // Without Claude Code of the user, no CLAUDE_CODE_EXECUTABLE: the Claude agent starts the claude binary of its SDK.
  const bundled = new CentralConfigurationService({ settings, central, claude: join(directory, 'missing'), environment: { PATH: '/usr/bin', HOME: directory } })
  assert.equal('CLAUDE_CODE_EXECUTABLE' in await bundled.childEnvironment(), false)
})

test('a Claude child takes the Central entry of Claude Code first, else the configuration of the main agent, and fails without both', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-claude-key-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const settings = join(directory, 'settings.json')
  const central = join(directory, 'central')
  const ran = join(directory, 'central-ran')
  // The Central command of the test notes each run in a file and prints a configuration of the main agent.
  const centralScript = (body) => writeFile(central, `#!/bin/sh\ntouch '${ran}'\n${body}\n`, { mode: 0o755 })
  await centralScript(`printf '%s' '${JSON.stringify({ anthropic: { apiKey: 'pi-key', baseUrl: 'http://127.0.0.1:9/wire/pi/' } })}'`)
  const configuration = new CentralConfigurationService({ settings, central, claude: join(directory, 'missing'), environment: { PATH: '/usr/bin', HOME: directory } })
  const log = []
  t.mock.method(process.stderr, 'write', text => { log.push(String(text)); return true })

  // The Central entry of the settings of Claude Code: the Central command does not run.
  await writeFile(settings, JSON.stringify({ apiKeyHelper: 'echo test-key', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/wire/test' } }))
  let environment = await configuration.childEnvironment()
  assert.equal(environment.ANTHROPIC_API_KEY, 'test-key')
  assert.equal(environment.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/wire/test')
  assert.equal(existsSync(ran), false)
  assert.equal((await configuration.claudeConfiguration()).source, 'settings')

  // No settings of Claude Code: the configuration of the main agent, with one log line.
  await rm(settings)
  log.length = 0
  environment = await configuration.childEnvironment()
  assert.equal(environment.ANTHROPIC_API_KEY, 'pi-key')
  assert.equal(environment.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/wire/pi/')
  const fallback = log.filter(line => line.includes('The settings of Claude Code give no Central entry'))
  assert.equal(fallback.length, 1, log.join(''))
  assert.equal((await configuration.claudeConfiguration()).source, 'pi')

  // A base URL of the settings that is not the local proxy.
  await writeFile(settings, JSON.stringify({ apiKeyHelper: 'echo test-key', env: { ANTHROPIC_BASE_URL: 'https://example.com/wire/test' } }))
  assert.equal((await configuration.childEnvironment()).ANTHROPIC_API_KEY, 'pi-key')

  // No configuration at all: the launch fails, and no log line holds the output of the command.
  await rm(settings)
  await centralScript("echo 'apiKey sk-secret-value'\nexit 7")
  log.length = 0
  await assert.rejects(configuration.childEnvironment(), { code: 'central' })
  assert.ok(!log.join('').includes('sk-secret-value'), log.join(''))
})

test('a key helper that fails or does not end in its time limit gives the pi route with a log line of its own', async t => {
  assert.equal(KEY_HELPER_TIMEOUT_MS, 60000)
  assert.equal(new CentralConfigurationService().keyHelperTimeout, 60000)
  const directory = await mkdtemp(join(tmpdir(), 'megachat-key-helper-'))
  const settings = join(directory, 'settings.json')
  const central = join(directory, 'central')
  await writeFile(central, `#!/bin/sh\nprintf '%s' '${JSON.stringify({ anthropic: { apiKey: 'pi-key', baseUrl: 'http://127.0.0.1:9/wire/pi/' } })}'\n`, { mode: 0o755 })
  // A short limit of the test stands for the 60 seconds, so the test does not wait.
  const configuration = new CentralConfigurationService({ settings, central, claude: join(directory, 'missing'), keyHelperTimeout: 200,
    environment: { PATH: '/usr/bin', HOME: directory } })
  const log = []
  t.mock.method(process.stderr, 'write', text => { log.push(String(text)); return true })
  const entry = helper => writeFile(settings, JSON.stringify({ apiKeyHelper: helper, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/wire/test' } }))
  const helperLine = 'The key helper of the Central entry of Claude Code failed or did not end in 0.2 seconds, so a Claude child uses the Central configuration of the main agent:'

  // A key helper that does not end in the time limit.
  await entry('exec sleep 5')
  const started = Date.now()
  let result = await configuration.claudeConfiguration()
  assert.ok(Date.now() - started < 4000)
  assert.deepEqual([result.source, result.fallback, result.apiKey], ['pi', 'helper', 'pi-key'])
  assert.equal(log.filter(line => line.includes(helperLine) && line.includes('signal=SIGTERM')).length, 1, log.join(''))
  assert.equal(log.filter(line => line.includes('give no Central entry')).length, 0, log.join(''))

  // A key helper that fails, and a key helper that gives no key.
  for (const helper of ['exit 3', 'true']) {
    await entry(helper)
    log.length = 0
    result = await configuration.claudeConfiguration()
    assert.deepEqual([result.source, result.fallback], ['pi', 'helper'], helper)
    assert.equal(log.filter(line => line.includes(helperLine)).length, 1, log.join(''))
  }

  // No Central entry: no settings, or a key helper without a base URL.
  await rm(settings)
  log.length = 0
  result = await configuration.claudeConfiguration()
  assert.deepEqual([result.source, result.fallback], ['pi', 'entry'])
  assert.equal(log.filter(line => line.includes('The settings of Claude Code give no Central entry')).length, 1, log.join(''))
  await writeFile(settings, JSON.stringify({ apiKeyHelper: 'echo test-key' }))
  assert.equal((await configuration.claudeConfiguration()).fallback, 'entry')
})

test('the key helper of Central and each child find a bare central in the directory of the Central command', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-central-path-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  // As the installer of Central does, the Central command is only in its own directory, which is not on the PATH.
  const tools = join(directory, 'local-bin')
  await mkdir(tools)
  const central = join(tools, 'central')
  await writeFile(central, '#!/bin/sh\n[ "$1 $2" = "proxy start" ] && echo helper-key-0123456789abcdef && exit 0\nexit 3\n', { mode: 0o755 })
  const settings = join(directory, 'settings.json')
  // The key helper that `central add claude-code` writes calls central by its bare name.
  await writeFile(settings, JSON.stringify({ apiKeyHelper: 'central proxy start --ensure-updated --caller agent --return-key',
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/wire/test' } }))
  assert.ok(!(process.env.PATH ?? '').split(delimiter).includes(tools))
  const configuration = new CentralConfigurationService({ settings, central, claude: join(directory, 'missing'), environment: { PATH: '/usr/bin' } })
  const environment = await configuration.childEnvironment()
  assert.equal(environment.ANTHROPIC_API_KEY, 'helper-key-0123456789abcdef')
  assert.equal((await configuration.claudeConfiguration()).source, 'settings')
  // A Claude child, a Codex child and the app-server of the Codex history get the directory after the node.
  assert.deepEqual(environment.PATH.split(delimiter), [dirname(process.execPath), tools, '/usr/bin'])
  const codex = (await configuration.childLaunch('codex')).env.PATH.split(delimiter)
  assert.deepEqual(codex.slice(1), [dirname(process.execPath), tools, '/usr/bin'])
  assert.deepEqual(configuration.codexAppServerLaunch().env.PATH.split(delimiter).slice(1), [dirname(process.execPath), tools, '/usr/bin'])
})

test('the app-server of the Codex history starts through Central with the PATH of a Codex child', () => {
  const configuration = new CentralConfigurationService({ central: '/central', environment: { PATH: '/usr/bin' } })
  const launch = configuration.codexAppServerLaunch()
  assert.equal(launch.command, '/central')
  assert.deepEqual(launch.args, ['run', 'codex', '--', 'app-server', '--listen', 'stdio://'])
  const path = launch.env.PATH.split(delimiter)
  assert.match(path[0], /bin\/?$/)
  assert.equal(path[1], dirname(process.execPath))
  assert.equal(path.at(-1), '/usr/bin')
  // bin/codex then starts Codex directly, not the Codex ACP.
  assert.equal(launch.env.MEGACHAT_CODEX_ARGS, '[]')
})

test('bin/codex starts the Codex of the user, else the Codex that npm installed with the Codex agent', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-codex-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const user = join(directory, 'user')
  await mkdir(user)
  await writeFile(join(user, 'codex'), '#!/bin/sh\necho user codex\n', { mode: 0o755 })
  const shim = fileURLToPath(new URL('../bin/codex', import.meta.url))
  const codex = path => execFileSync(process.execPath, [shim, '--version'], { encoding: 'utf8', timeout: 20000,
    env: { HOME: directory, CODEX_HOME: directory, PATH: path, MEGACHAT_CODEX_ARGS: '[]' } }).trim()
  assert.equal(codex([user, '/usr/bin', '/bin'].join(delimiter)), 'user codex')
  assert.match(codex(['/usr/bin', '/bin'].join(delimiter)), /^codex-cli /)
  // The arguments of Central are options of codex, so they come before the subcommand that the Codex ACP gives.
  await writeFile(join(user, 'codex'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 })
  const ordered = execFileSync(process.execPath, [shim, 'app-server', '--listen', 'stdio://'], { encoding: 'utf8', timeout: 20000,
    env: { HOME: directory, PATH: [user, '/usr/bin', '/bin'].join(delimiter), MEGACHAT_CODEX_ARGS: '["--profile","jetbrains-central","-c","model_provider=jetbrains-central"]' } }).trim()
  // Codex refuses --profile for app-server, so the profile goes, and the route of Central in -c stays.
  assert.equal(ordered, '-c model_provider=jetbrains-central app-server --listen stdio://')
  const exec = execFileSync(process.execPath, [shim, 'exec', 'hello'], { encoding: 'utf8', timeout: 20000,
    env: { HOME: directory, PATH: [user, '/usr/bin', '/bin'].join(delimiter), MEGACHAT_CODEX_ARGS: '["--profile","jetbrains-central"]' } }).trim()
  assert.equal(exec, '--profile jetbrains-central exec hello')
})

test('Megachat finds the Junie of MEGACHAT_JUNIE, else of the PATH, else the newest Junie of the ACP registry of a JetBrains IDE', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-junie-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const junie = async (path, mode = 0o755) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '#!/bin/sh\n', { mode })
    return path
  }
  const caches = join(directory, 'caches')
  await junie(join(caches, 'IntelliJIdea2026.3', 'acp-agents', 'junie', '4171.7.0', 'junie'))
  const newest = await junie(join(caches, 'IntelliJIdea2027.1', 'acp-agents', 'junie', '4231.10.0', 'junie'))
  await junie(join(caches, 'PyCharm2027.1', 'acp-agents', 'junie', '4231.4.0', 'junie'))
  // A version directory without an executable, and a directory that is no version, do not count.
  await junie(join(caches, 'GoLand2027.1', 'acp-agents', 'junie', '9999.0.0', 'junie'), 0o644)
  await junie(join(caches, 'GoLand2027.1', 'acp-agents', 'junie', 'latest', 'junie'))
  const user = await junie(join(directory, 'user', 'junie'))
  const explicit = await junie(join(directory, 'custom', 'my-junie'))
  const bin = fileURLToPath(new URL('../bin', import.meta.url))
  assert.equal(await findJunie({ environment: { PATH: '/usr/bin' }, caches: [caches, join(directory, 'none')] }), newest)
  // The directory bin of Megachat holds the shim, not a Junie.
  assert.equal(await findJunie({ environment: { PATH: [bin, dirname(user)].join(delimiter) }, caches: [caches] }), user)
  assert.equal(await findJunie({ environment: { PATH: dirname(user), [JUNIE_VARIABLE]: explicit }, caches: [caches] }), explicit)
  // A path of MEGACHAT_JUNIE that the user cannot run gives no Junie, so the user sees the mistake.
  assert.equal(await findJunie({ environment: { PATH: dirname(user), [JUNIE_VARIABLE]: join(directory, 'none') }, caches: [caches] }), undefined)
  assert.equal(await findJunie({ environment: { PATH: '/usr/bin' }, caches: [join(directory, 'none')] }), undefined)
})

test('Junie runs through Central with the shim bin/junie first on PATH, the found Junie, and no variable of Claude Code', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-junie-launch-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const found = join(directory, 'junie')
  await writeFile(found, '#!/bin/sh\nprintf "%s|" "$@"\n', { mode: 0o755 })
  const configuration = new CentralConfigurationService({ central: '/central', environment: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'key',
    CLAUDE_CODE_ENTRYPOINT: 'cli', MEGACHAT_HOME: '/state', [JUNIE_VARIABLE]: found } })
  const launch = await configuration.childLaunch('junie')
  assert.deepEqual([launch.command, launch.args], ['/central', ['run', 'junie', '--', '--acp=true']])
  assert.equal(launch.env[JUNIE_PATH_VARIABLE], found)
  assert.deepEqual(Object.keys(launch.env).filter(name => /^(ANTHROPIC_|CLAUDE)/.test(name) || name === 'MEGACHAT_HOME'), [])
  const path = launch.env.PATH.split(delimiter)
  assert.equal(path[0].replace(/\/$/, ''), fileURLToPath(new URL('../bin', import.meta.url)))
  assert.equal(path.at(-1), '/usr/bin')
  // Central starts junie of the PATH with its own arguments. The shim gives each argument to the found Junie.
  const shim = fileURLToPath(new URL('../bin/junie', import.meta.url))
  assert.equal(execFileSync(process.execPath, [shim, '--mcp-location=/m', '--acp=true'], { encoding: 'utf8', env: launch.env }), '--mcp-location=/m|--acp=true|')
  const missing = new CentralConfigurationService({ central: '/central', environment: { PATH: '/usr/bin' } })
  missing.junie = async () => undefined
  await assert.rejects(missing.childLaunch('junie'), { code: 'junieMissing' })
})

test('the model registry has Gemini 4 Neon of pi-ai on the Google route of Central, and the choice of the main agent offers it with xhigh', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-gemini-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const central = join(directory, 'central')
  // Invented values: the output of `central run pi` has a route for each provider.
  await writeFile(central, `#!/bin/sh\nprintf '%s' '${JSON.stringify({
    anthropic: { apiKey: 'Ka1', baseUrl: 'http://127.0.0.1:9/wire/Ka1/pi/anthropic' },
    'google-vertex': { apiKey: 'Gv2', baseUrl: 'http://127.0.0.1:9/wire/Gv2/pi/vertex/v1beta1/projects/wire-project/locations/wire-location' } })}'\n`, { mode: 0o755 })
  const models = new CentralConfigurationService({ central, environment: { PATH: '/usr/bin' } }).models()
  const neon = models.getModel('google-vertex', 'gemini-4-neon')
  assert.deepEqual([neon.name, neon.api, neon.contextWindow, neon.reasoning], ['Gemini 4 Neon', 'google-vertex', 1048576, true])
  const auth = await models.getAuth(neon)
  assert.deepEqual([auth.auth.apiKey, auth.auth.baseUrl, auth.source],
    ['Gv2', 'http://127.0.0.1:9/wire/Gv2/pi/vertex/v1beta1/projects/wire-project/locations/wire-location', 'JetBrains Central'])
  assert.equal((await models.getAuth(models.getModel('anthropic', 'claude-opus-5-5'))).auth.apiKey, 'Ka1')
  const { MegachatSettings, SettingsStore } = await import('../src/Settings.mjs')
  const settings = new MegachatSettings(await SettingsStore.open(undefined), { models, environment: {} })
  assert.ok(settings.mainAgent().model.options.some(option => option.value === 'google-vertex/gemini-4-neon' && option.name === 'Gemini 4 Neon'))
  const chosen = await settings.setMainAgent('model', 'google-vertex/gemini-4-neon')
  assert.equal(chosen.model.value, 'google-vertex/gemini-4-neon')
  // The registry of pi-ai gives Gemini 4 Neon the levels low, medium, high and xhigh, so the default level low stays.
  assert.deepEqual([chosen.thinking.value, chosen.thinking.options.map(option => option.value)], ['low', ['low', 'medium', 'high', 'xhigh']])
  assert.equal((await settings.setMainAgent('thinking', 'xhigh')).thinking.value, 'xhigh')
  // Gemini 4 Neon has no level max: a choice of max gets the next level that it supports.
  await settings.setMainAgent('model', 'anthropic/claude-opus-5-5')
  await settings.setMainAgent('thinking', 'max')
  assert.equal((await settings.setMainAgent('model', 'google-vertex/gemini-4-neon')).thinking.value, 'xhigh')
  // The registry has one Google model for the route of Central, and its definition comes from pi-ai.
  assert.deepEqual(models.getModels().filter(model => model.provider === 'google-vertex').map(model => model.id), ['gemini-4-neon'])
})

test('the Central configuration gives the secret filter its exact key and base URL, also after a refresh, and keeps them in the memory only', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-secrets-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  // Invented values. The key file changes, as a refreshed configuration does.
  const keys = ['Qm7Tz2Lw9Xc4Vb8Nk1Rj6Hs3Fd5Gp0Ya2Ue', 'Pk3Wq8Zr1Xn6Cm9Vt4Bs7Lh2Jd5Fg0Ka8Ty']
  const keyFile = join(directory, 'key')
  const settings = join(directory, 'settings.json')
  const central = join(directory, 'central')
  await writeFile(settings, JSON.stringify({ apiKeyHelper: `cat '${keyFile}'`, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:9/wire/${keys[0]}` } }))
  await writeFile(keyFile, `${keys[0]}\n`)
  await writeFile(central, `#!/bin/sh\nprintf '%s' '${JSON.stringify({ anthropic: { apiKey: 'Zx5Cv8Bn2Mq7Wl4Rt9Ys1Hd6Gf3Kj0Pa', baseUrl: `http://127.0.0.1:9/wire/${keys[1]}/` } })}'\n`, { mode: 0o755 })
  const configuration = new CentralConfigurationService({ settings, central, claude: '/air/claude', environment: { PATH: '/usr/bin', HOME: directory } })
  const marker = message('sessions.secret')
  const shown = text => redactSecrets(text, configuration.secrets)
  // Before a read, the filter knows no value. A key without a known prefix then stays when no pattern finds it.
  assert.equal(shown(`key ${keys[0]}`), `key ${keys[0]}`)
  await configuration.childEnvironment()
  assert.equal(shown(`key ${keys[0]}, base http://127.0.0.1:9/wire/${keys[0]}, path /wire/${keys[0]}/v1`), `key ${marker}, base ${marker}, path /wire/${marker}/v1`)
  await writeFile(keyFile, `${keys[1]}\n`)
  await writeFile(settings, JSON.stringify({ apiKeyHelper: `cat '${keyFile}'`, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:9/wire/${keys[1]}` } }))
  await configuration.childEnvironment()
  // The configuration of the main agent adds its values too.
  await configuration.pi()
  assert.equal(shown(`${keys[0]} ${keys[1]} Zx5Cv8Bn2Mq7Wl4Rt9Ys1Hd6Gf3Kj0Pa http://127.0.0.1:9/wire/${keys[1]}/`), `${marker} ${marker} ${marker} ${marker}`)
  assert.ok(!inspect(configuration, { showHidden: true, depth: 10 }).includes(keys[1]))
  assert.ok(!JSON.stringify(configuration).includes(keys[1]))
})

test('a child agent gets the file mask of the user, the daemon keeps the mask 077 for its own files, and its log gets the mode 0600', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-mask-'))
  const agents = await realpath(await mkdtemp(join(tmpdir(), 'megachat-mask-agents-')))
  t.after(async () => {
    try { await stopDaemon(directory) }
    finally {
      await rm(directory, { force: true, recursive: true })
      await rm(agents, { force: true, recursive: true })
    }
  })
  for (const name of ['claude', 'codex', 'workspace']) await mkdir(join(agents, name))
  // A log of an earlier start with a wider mode. The open of a file that exists keeps its mode.
  await mkdir(join(directory, 'daemon'), { mode: 0o700 })
  await writeFile(join(directory, 'daemon', 'daemon.log'), '', { mode: 0o644 })
  await chmod(join(directory, 'daemon', 'daemon.log'), 0o644)
  // The mask 027 differs from the usual 022 of the test runner and from the 077 of Megachat. `start` sets 077 before it
  // starts the daemon, so only the mask that `start` got can reach the agent.
  const starting = spawn('/bin/sh', ['-c', 'umask 027; exec "$0" "$@"', process.execPath, join(root, 'src', 'main.mjs'), 'start', directory], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: `--import "${join(root, 'test', 'mask-daemon.mjs')}"`, MEGACHAT_TEST_MASK_AGENTS: agents },
  })
  let errors = ''
  starting.stderr.on('data', chunk => { errors += chunk })
  const [code] = await once(starting, 'exit')
  assert.equal(code, 0, errors)
  const { accounts } = JSON.parse(await readFile(join(agents, 'accounts.json'), 'utf8'))
  assert.deepEqual(accounts.map(account => account.status), ['started', 'started'])
  for (const agent of ['claude', 'codex']) {
    assert.equal((await stat(join(agents, agent, 'session-request.json'))).mode & 0o777, 0o640, agent)
  }
  assert.equal((await stat(join(directory, 'conversation.sqlite'))).mode & 0o777, 0o600)
  assert.equal((await stat(join(directory, 'daemon', 'daemon.log'))).mode & 0o777, 0o600)
})

test('parseCliVersion recognizes Air CLI and Central CLI versions and rejects unrelated output', () => {
  assert.deepEqual(parseCliVersion('air 3.2.0 (commit: 5f7ac758, built: 2026-12-11T14:37:42Z)\n'), { flavor: 'air', version: '3.2.0', major: 3 })
  assert.deepEqual(parseCliVersion('air 2.9.1\n'), { flavor: 'air', version: '2.9.1', major: 2 })
  assert.deepEqual(parseCliVersion('central 2.5.0 (commit: abc)\n'), { flavor: 'central', version: '2.5.0', major: 2 })
  assert.deepEqual(parseCliVersion('central version 3.0.0\n'), { flavor: 'central', version: '3.0.0', major: 3 })
  assert.deepEqual(parseCliVersion('JetBrains Air CLI v4.1\n'), { flavor: 'air', version: '4.1', major: 4 })
  assert.equal(parseCliVersion('{"anthropic":{"apiKey":"k","baseUrl":"http://127.0.0.1:9/wire/k"}}'), undefined)
  assert.equal(parseCliVersion('Central CLI has been renamed to Air CLI. Use air instead.'), undefined)
  assert.equal(parseCliVersion(''), undefined)
})

test('Air CLI 3.x wins over the Central rename stub, and versions before 3.0 or broken air binaries fall back cleanly', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'megachat-cli-versions-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const piJson = key => JSON.stringify({ anthropic: { apiKey: key, baseUrl: `http://127.0.0.1:9/wire/${key}` } })
  const writeExec = async (path, body, mode = 0o755) => {
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, mode)
    return path
  }
  const junie = await writeExec(join(directory, 'junie'), 'exit 0')
  const renameStub = 'echo "Central CLI has been renamed to Air CLI. Use air instead." >&2\nexit 2'

  // 1. Air CLI 3.2.0 alongside the Central rename stub.
  const air = await writeExec(join(directory, 'air'), `
case "$1" in
  --version) echo "air 3.2.0 (commit: abc)" ;;
  agents) [ "$2 $3" = "run pi" ] && printf '%s' '${piJson('air-v3-key')}' && exit 0; exit 2 ;;
  *) echo 'unknown command "'"$1"'" for "air"' >&2; exit 2 ;;
esac`)
  const central = await writeExec(join(directory, 'central'), renameStub)
  const v3 = new CentralConfigurationService({ air, central, environment: { PATH: '/usr/bin', [JUNIE_VARIABLE]: junie } })
  assert.equal((await v3.pi()).apiKey, 'air-v3-key')
  assert.deepEqual((await v3.childLaunch('codex')).args, ['agents', 'run', 'codex', '--'])
  assert.equal((await v3.childLaunch('codex')).command, air)
  assert.deepEqual((await v3.childLaunch('junie')).args, ['agents', 'run', 'junie', '--', '--acp=true'])
  assert.deepEqual(v3.codexAppServerLaunch().args, ['agents', 'run', 'codex', '--', 'app-server', '--listen', 'stdio://'])

  // 2. Air CLI 3.2.0 alone (no central file on disk).
  const airOnly = new CentralConfigurationService({ air, central: join(directory, 'absent-central'), environment: { PATH: '/usr/bin' } })
  assert.equal((await airOnly.pi()).apiKey, 'air-v3-key')
  assert.equal((await airOnly.childLaunch('codex')).command, air)

  // 3. Central CLI 2.5.0 alone (no air file on disk).
  const centralV2 = await writeExec(join(directory, 'central-v2'), `
case "$1" in
  --version) echo "central 2.5.0" ;;
  run) [ "$2" = "pi" ] && printf '%s' '${piJson('central-v2-key')}' && exit 0; exit 2 ;;
  *) echo 'unknown command "'"$1"'" for "central"' >&2; exit 2 ;;
esac`)
  const fallbackMissingAir = new CentralConfigurationService({ air: join(directory, 'absent-air'), central: centralV2, environment: { PATH: '/usr/bin' } })
  assert.equal((await fallbackMissingAir.pi()).apiKey, 'central-v2-key')
  assert.deepEqual([(await fallbackMissingAir.childLaunch('codex')).command, (await fallbackMissingAir.childLaunch('codex')).args],
    [centralV2, ['run', 'codex', '--']])

  // 4. Unrelated / broken air binary (such as Go's air or non-executable or failing) falls back to working Central 2.5.0.
  for (const [label, body, mode] of [
    ['non-jetbrains', 'echo "wrong tool" >&2\nexit 2', 0o755],
    ['non-executable', 'echo "air 3.2.0"', 0o644],
    ['invalid-json', '[ "$1" = "--version" ] && echo "air 3.2.0" && exit 0\necho "not json"', 0o755],
    ['failing-air', '[ "$1" = "--version" ] && echo "air 3.2.0" && exit 0\necho "broken" >&2\nexit 1', 0o755],
  ]) {
    const brokenAir = await writeExec(join(directory, `air-${label}`), body, mode)
    const service = new CentralConfigurationService({ air: brokenAir, central: centralV2, environment: { PATH: '/usr/bin' } })
    assert.equal((await service.pi()).apiKey, 'central-v2-key', label)
    assert.equal((await service.childLaunch('codex')).command, centralV2, label)
  }

  // 5. Air CLI 2.x uses `run`, and Central CLI 3.x uses `agents run`.
  const airV2 = await writeExec(join(directory, 'air-v2'), `
case "$1" in
  --version) echo "air 2.9.0" ;;
  run) [ "$2" = "pi" ] && printf '%s' '${piJson('air-v2-key')}' && exit 0; exit 2 ;;
  *) echo 'unknown command "'"$1"'" for "air"' >&2; exit 2 ;;
esac`)
  const v2AirService = new CentralConfigurationService({ air: airV2, environment: { PATH: '/usr/bin' } })
  assert.equal((await v2AirService.pi()).apiKey, 'air-v2-key')
  assert.deepEqual((await v2AirService.childLaunch('codex')).args, ['run', 'codex', '--'])

  const centralV3 = await writeExec(join(directory, 'central-v3'), `
case "$1" in
  --version) echo "central 3.0.0" ;;
  agents) [ "$2 $3" = "run pi" ] && printf '%s' '${piJson('central-v3-key')}' && exit 0; exit 2 ;;
  *) echo 'unknown command "'"$1"'" for "central"' >&2; exit 2 ;;
esac`)
  const v3CentralService = new CentralConfigurationService({ central: centralV3, environment: { PATH: '/usr/bin' } })
  assert.equal((await v3CentralService.pi()).apiKey, 'central-v3-key')
  assert.deepEqual((await v3CentralService.childLaunch('codex')).args, ['agents', 'run', 'codex', '--'])

  // 6. Unknown subcommand retries the alternate syntax on the same binary (even without a recognized --version).
  const customV3 = await writeExec(join(directory, 'custom-cli'), `
if [ "$1 $2 $3" = "agents run pi" ]; then printf '%s' '${piJson('retry-v3-key')}'; exit 0; fi
echo 'Error: unknown command "'"$1"'"' >&2
exit 2`)
  const retryService = new CentralConfigurationService({ central: customV3, environment: { PATH: '/usr/bin' } })
  assert.equal((await retryService.pi()).apiKey, 'retry-v3-key')
  assert.deepEqual((await retryService.childLaunch('codex')).args, ['agents', 'run', 'codex', '--'])

  // 7. Live upgrade while running: starts on Central 2.5.0, then Air 3.2.0 is installed and Central becomes the rename stub.
  const liveDir = join(directory, 'live')
  await mkdir(liveDir)
  const liveAir = join(liveDir, 'air')
  const liveCentral = await writeExec(join(liveDir, 'central'), `
case "$1" in
  --version) echo "central 2.5.0" ;;
  run) [ "$2" = "pi" ] && printf '%s' '${piJson('before-upgrade')}' && exit 0; exit 2 ;;
esac`)
  const live = new CentralConfigurationService({ air: liveAir, central: liveCentral, environment: { PATH: '/usr/bin' } })
  assert.equal((await live.pi()).apiKey, 'before-upgrade')
  assert.deepEqual([(await live.childLaunch('codex')).command, (await live.childLaunch('codex')).args], [liveCentral, ['run', 'codex', '--']])
  // Simulate Air CLI 3.2.0 upgrade replacing central with the rename stub.
  await writeExec(liveAir, `
case "$1" in
  --version) echo "air 3.2.0" ;;
  agents) [ "$2 $3" = "run pi" ] && printf '%s' '${piJson('after-upgrade')}' && exit 0; exit 2 ;;
esac`)
  await writeExec(liveCentral, renameStub)
  assert.equal((await live.pi()).apiKey, 'after-upgrade')
  assert.deepEqual([(await live.childLaunch('codex')).command, (await live.childLaunch('codex')).args], [liveAir, ['agents', 'run', 'codex', '--']])
})
