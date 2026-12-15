import { constants, existsSync } from 'node:fs'
import { access, chmod, copyFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { bundledBinaries, CentralConfigurationService } from './CentralConfigurationService.mjs'
import { DaemonClient, processEnded, STOP_WAIT_MS } from './DaemonClient.mjs'
import { megachatVersion } from './MegachatBuild.mjs'
import { message } from './messages.mjs'
import { ENTRY_GIT_VARIABLES, npmPathEntry } from './npmEnvironment.mjs'
import { gitCheckout } from './sourceBuildId.mjs'

/** A test sets this variable, so that no test can reach the `acp.json` of the user. */
export const ACP_CONFIG_VARIABLE = 'MEGACHAT_ACP_CONFIG'
/** Air derives the agent ID `acp.megachat` from this name. */
const ENTRY = 'Megachat'
/**
 * The agent ID of Megachat as an agent of the ACP registry. Air gives the application session to this agent and to the
 * agent `acp.megachat` of the entry [ENTRY]. Both use one state directory, so both rows show one conversation.
 */
export const REGISTRY_AGENT = 'acp.registry.megachat-acp'
/** A test sets this variable, so that no test can reach the overlay file of the user. */
export const OVERLAY_VARIABLE = 'MEGACHAT_ACP_OVERLAY'
/** A test sets this variable, so that no test reads the `installed.json` of the user. */
export const INSTALLED_VARIABLE = 'MEGACHAT_ACP_INSTALLED'
/** The package spec of the last release for npx. `#semver:x` selects the tag `v<version>` with the highest version. */
export const RELEASE_SPEC = 'github:ignatov/megachat#semver:x'
/** The command and the arguments of the npx entry. `install` 0.3.0 and 0.4.0 wrote an entry with only these keys. */
const NPX_START = { command: 'npx', args: ['-y', RELEASE_SPEC, 'acp'] }
/**
 * The entry of a copy that is not a git checkout. The IDE starts `npx` with its own Node.js, and npx starts the last
 * release. So the next start of the agent after a release starts the new release. The `env` holds the time limits of
 * git for a stalled transfer of npx (see [ENTRY_GIT_VARIABLES]).
 */
export const RELEASE_ENTRY = { ...NPX_START, env: { ...ENTRY_GIT_VARIABLES } }

/** The ACP configuration of the JetBrains IDEs: `~/.jetbrains/acp.json`, or the file that the variable names. */
export function acpConfigPath(environment = process.env) {
  return environment[ACP_CONFIG_VARIABLE] ? resolve(environment[ACP_CONFIG_VARIABLE]) : join(homedir(), '.jetbrains', 'acp.json')
}

/**
 * The overlay file of Air: `~/.jetbrains/acp-registry-installed-overlay.json`, or the file that the variable names. Air
 * starts an installed registry agent with the `local` command of its overlay entry.
 */
export function overlayPath(environment = process.env) {
  // The variable of this process also counts, so that a caller with its own environment in a test stays on the test file.
  const variable = environment[OVERLAY_VARIABLE] || process.env[OVERLAY_VARIABLE]
  return variable ? resolve(variable)
    : join(homedir(), '.jetbrains', 'acp-registry-installed-overlay.json')
}

/**
 * The file of the installed ACP agents that all JetBrains IDEs of the user share, in the common data directory of the
 * IDE, or the file that the variable names. macOS: `~/Library/Application Support/JetBrains`. Windows: `%APPDATA%\JetBrains`.
 * Linux: `$XDG_DATA_HOME/JetBrains`, else `~/.local/share/JetBrains`.
 */
export function installedAgentsPath(environment = process.env, platform = process.platform) {
  const variable = environment[INSTALLED_VARIABLE] || process.env[INSTALLED_VARIABLE]
  if (variable) return resolve(variable)
  const base = platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : platform === 'win32' ? environment.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : environment.XDG_DATA_HOME && isAbsolute(environment.XDG_DATA_HOME) ? environment.XDG_DATA_HOME : join(homedir(), '.local', 'share')
  return join(base, 'JetBrains', 'acp-agents', 'installed.json')
}

/**
 * Whether Air installed the registry agent of Megachat: `installed` when `agents` of the file [path] has
 * [REGISTRY_AGENT], `absent` when it has not or when the file does not exist, else `unreadable`.
 */
export async function registryAgent(path) {
  let installed
  try { installed = JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { return error.code === 'ENOENT' ? 'absent' : 'unreadable' }
  if (!plainObject(installed) || (installed.agents !== undefined && !plainObject(installed.agents))) return 'unreadable'
  return plainObject(installed.agents?.[REGISTRY_AGENT]) ? 'installed' : 'absent'
}

/**
 * A path of the running Node.js that stays valid after an upgrade: the first `node` on [path] that is the same file as
 * [execPath], else [execPath]. A Homebrew Node.js runs from a versioned Cellar path, and the next upgrade removes it.
 */
export async function stableNodePath({ execPath = process.execPath, path = process.env.PATH ?? '', platform = process.platform } = {}) {
  const target = await realpath(execPath)
  for (const directory of path.split(delimiter).filter(item => isAbsolute(item))) {
    const candidate = join(directory, platform === 'win32' ? 'node.exe' : 'node')
    try { if (await realpath(candidate) === target) return candidate }
    catch { /* This directory has no node. */ }
  }
  return execPath
}

const plainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether [entry] is the entry that `install` 0.2.0 wrote: Node.js starts `bin/megachat.mjs acp` of a copy in an
 * `_npx` directory of npm, and the entry has no other key. Only `install` wrote such an entry, and its copy came from
 * the same install line. So `install` replaces it with [RELEASE_ENTRY].
 */
export function earlierEntry(entry) {
  return plainObject(entry) && Object.keys(entry).sort().join() === 'args,command'
    && typeof entry.command === 'string' && /(^|[\\/])node(\.exe)?$/.test(entry.command)
    && Array.isArray(entry.args) && entry.args.length === 2 && entry.args[1] === 'acp' && typeof entry.args[0] === 'string'
    && /[\\/]_npx[\\/][^\\/]+[\\/]node_modules[\\/]megachat[\\/]bin[\\/]megachat\.mjs$/.test(entry.args[0])
}

/**
 * Whether [entry] is the entry that `install` 0.3.0 and 0.4.0 wrote: [RELEASE_ENTRY] without the `env`, and with no
 * other key. So `install` replaces it with [RELEASE_ENTRY]. An entry with an `env` of the user stays a different entry.
 */
export function entryWithoutTimeLimits(entry) {
  return isDeepStrictEqual(entry, NPX_START)
}

/**
 * Reads the file [path] as an ACP configuration. The result is `missing`, `unreadable`, or `read` with the
 * `configuration`. A file that is not a JSON object, or whose `agent_servers` is not an object, is `unreadable`.
 */
async function readConfiguration(path) {
  let text
  try { text = await readFile(path, 'utf8') }
  catch (error) { return { status: error.code === 'ENOENT' ? 'missing' : 'unreadable' } }
  let configuration
  try { configuration = JSON.parse(text) }
  catch { return { status: 'unreadable' } }
  if (!plainObject(configuration) || (configuration.agent_servers !== undefined && !plainObject(configuration.agent_servers))) {
    return { status: 'unreadable' }
  }
  return { status: 'read', configuration }
}

/** Copies the file [path] to `<path>.before-megachat-<UTC time>` with the mode of the file, and gives the copy. */
async function backUp(path, now) {
  const backup = `${path}.before-megachat-${now.toISOString().replace(/[-:]|\.\d+/g, '')}`
  await copyFile(path, backup, constants.COPYFILE_EXCL)
  await chmod(backup, (await stat(path)).mode & 0o777)
  return backup
}

/**
 * Adds [entry] as `Megachat` to `agent_servers` of the file [path]. The result is `created`, `added`, `replaced`,
 * `same`, `different` or `unreadable`. Only `created`, `added` and `replaced` write a file. A different entry gives
 * `replaced` when [replaceable] accepts it, else `different`. Before `added` and `replaced`, this copies the file to
 * `<path>.before-megachat-<UTC time>`. They keep each other key, the key order and the mode of the file.
 */
export async function writeEntry(path, entry, now = new Date(), replaceable = () => false) {
  const read = await readConfiguration(path)
  if (read.status === 'missing') {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify({ agent_servers: { [ENTRY]: entry } }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    return { status: 'created' }
  }
  if (read.status === 'unreadable') return read
  const { configuration } = read
  const existing = configuration.agent_servers?.[ENTRY]
  if (existing !== undefined && isDeepStrictEqual(existing, entry)) return { status: 'same' }
  if (existing !== undefined && !replaceable(existing)) return { status: 'different', existing }
  const backup = await backUp(path, now)
  // An entry that the file holds keeps its place among the keys.
  configuration.agent_servers = { ...configuration.agent_servers, [ENTRY]: entry }
  await writeFile(path, `${JSON.stringify(configuration, null, 2)}\n`)
  return existing === undefined ? { status: 'added', backup } : { status: 'replaced', backup, existing }
}

/**
 * Whether [entry] is the entry that `install` writes in a git checkout: Node.js starts `bin/megachat.mjs acp` of a
 * directory, and the entry has no other key. The directory can be another checkout than this copy.
 */
export function checkoutEntry(entry) {
  return plainObject(entry) && Object.keys(entry).sort().join() === 'args,command'
    && typeof entry.command === 'string' && /(^|[\\/])node(\.exe)?$/.test(entry.command)
    && Array.isArray(entry.args) && entry.args.length === 2 && entry.args[1] === 'acp' && typeof entry.args[0] === 'string'
    && /(^|[\\/])bin[\\/]megachat\.mjs$/.test(entry.args[0])
}

/**
 * Whether an `install` of Megachat wrote [entry]: [RELEASE_ENTRY], an [entryWithoutTimeLimits], an [earlierEntry] or a
 * [checkoutEntry]. An entry with another key, such as an `env` of the user, is the entry of another program.
 */
export function ownEntry(entry) {
  return isDeepStrictEqual(entry, RELEASE_ENTRY) || entryWithoutTimeLimits(entry) || earlierEntry(entry) || checkoutEntry(entry)
}

/**
 * Finds the entry `Megachat` of the file [path]. The result is `absent`, `ours` when [ours] accepts the entry,
 * `different` or `unreadable`. A missing file gives `absent`. `ours` and `different` give the entry as `existing`.
 */
async function findEntry(path, ours) {
  const read = await readConfiguration(path)
  if (read.status === 'missing') return { status: 'absent' }
  if (read.status === 'unreadable') return read
  const existing = read.configuration.agent_servers?.[ENTRY]
  if (existing === undefined) return { status: 'absent' }
  return { status: ours(existing) ? 'ours' : 'different', existing, configuration: read.configuration }
}

/**
 * Removes the entry `Megachat` from `agent_servers` of the file [path] when [ours] accepts it. The result is `absent`,
 * `removed`, `different` or `unreadable`. Only `removed` writes a file. Before it writes, it copies the file to
 * `<path>.before-megachat-<UTC time>`. It keeps each other key, the key order, the mode of the file and the file
 * itself, also when `agent_servers` becomes empty.
 */
export async function removeEntry(path, now = new Date(), ours = ownEntry) {
  const { status, existing, configuration } = await findEntry(path, ours)
  if (status !== 'ours') return status === 'different' ? { status, existing } : { status }
  const backup = await backUp(path, now)
  delete configuration.agent_servers[ENTRY]
  await writeFile(path, `${JSON.stringify(configuration, null, 2)}\n`)
  return { status: 'removed', backup, existing }
}

/**
 * Reads the file [path] as an overlay file. The result is `missing`, `unreadable`, or `read` with the `overlay`. Air
 * also accepts comments and trailing commas, but a write of the JSON loses them, so such a file is `unreadable` here.
 * A file that is not a JSON object, or whose `agents` is not an object, is `unreadable` too.
 */
async function readOverlay(path) {
  let text
  try { text = await readFile(path, 'utf8') }
  catch (error) { return { status: error.code === 'ENOENT' ? 'missing' : 'unreadable' } }
  let overlay
  try { overlay = JSON.parse(text) }
  catch { return { status: 'unreadable' } }
  if (!plainObject(overlay) || (overlay.agents !== undefined && !plainObject(overlay.agents))) return { status: 'unreadable' }
  return { status: 'read', overlay }
}

/** The overlay entry that starts [local], a `command` with its `args`, for the registry agent of Megachat. */
export const overlayEntry = local => ({ agent: { distribution: { local } } })

/**
 * Whether `install` in a git checkout wrote the overlay entry [entry]: only `agent.distribution.local`, and the local
 * command is a [checkoutEntry]. The directory can be another checkout than this copy.
 */
export function ownOverlayEntry(entry) {
  const keys = value => plainObject(value) ? Object.keys(value).join() : ''
  return keys(entry) === 'agent' && keys(entry.agent) === 'distribution' && keys(entry.agent.distribution) === 'local'
    && checkoutEntry(entry.agent.distribution.local)
}

/**
 * Adds [entry] as [REGISTRY_AGENT] to `agents` of the overlay file [path]. The result is `created`, `added`, `same`,
 * `different` or `unreadable`, as for [writeEntry]. Only `created` and `added` write a file. Before `added`, this copies the file to
 * `<path>.before-megachat-<UTC time>`. It keeps each other key, the key order and the mode of the file.
 */
export async function writeOverlayEntry(path, entry, now = new Date()) {
  const read = await readOverlay(path)
  if (read.status === 'missing') {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify({ agents: { [REGISTRY_AGENT]: entry } }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    return { status: 'created' }
  }
  if (read.status === 'unreadable') return read
  const existing = read.overlay.agents?.[REGISTRY_AGENT]
  if (existing !== undefined && isDeepStrictEqual(existing, entry)) return { status: 'same' }
  if (existing !== undefined) return { status: 'different', existing }
  const backup = await backUp(path, now)
  read.overlay.agents = { ...read.overlay.agents, [REGISTRY_AGENT]: entry }
  await writeFile(path, `${JSON.stringify(read.overlay, null, 2)}\n`)
  return { status: 'added', backup }
}

/**
 * Removes the entry [REGISTRY_AGENT] from `agents` of the overlay file [path] when [ownOverlayEntry] accepts it. The
 * result is `absent`, `removed`, `different` or
 * `unreadable`. A missing file gives `absent`. Only `removed` writes a file, after a copy to
 * `<path>.before-megachat-<UTC time>`. It keeps each other key, the key order, the mode and the file itself.
 */
export async function removeOverlayEntry(path, now = new Date()) {
  const read = await readOverlay(path)
  if (read.status === 'missing') return { status: 'absent' }
  if (read.status === 'unreadable') return read
  const existing = read.overlay.agents?.[REGISTRY_AGENT]
  if (existing === undefined) return { status: 'absent' }
  if (!ownOverlayEntry(existing)) return { status: 'different', existing }
  const backup = await backUp(path, now)
  delete read.overlay.agents[REGISTRY_AGENT]
  await writeFile(path, `${JSON.stringify(read.overlay, null, 2)}\n`)
  return { status: 'removed', backup, existing }
}

/**
 * The second start of Megachat in Air: `installed.json` has the registry agent [REGISTRY_AGENT], and `acp.json` has
 * an entry `Megachat`. Gives the `path` of `acp.json`, the `existing` entry, and `own` when an `install` wrote it
 * ([ownEntry]), else `undefined`. An unreadable file gives `undefined`.
 */
export async function secondEntry({ environment = process.env, platform = process.platform } = {}) {
  if (await registryAgent(installedAgentsPath(environment, platform)) !== 'installed') return undefined
  const path = acpConfigPath(environment)
  const found = await findEntry(path, ownEntry)
  if (found.status !== 'ours' && found.status !== 'different') return undefined
  return { path, existing: found.existing, own: found.status === 'ours' }
}

/**
 * Removes the entry `Megachat` from `acp.json` at [path] after the choice of the user, also an entry that the user
 * changed, when [ours] accepts it, with a copy to `acp.json.before-megachat-<UTC time>`. The result is the result of
 * [removeEntry].
 */
export const removeSecondEntry = (path, now = new Date(), ours = () => true) => removeEntry(path, now, ours)

async function executable(path) {
  try { await access(path, constants.X_OK); return (await stat(path)).isFile() }
  catch { return false }
}

/**
 * The first `codex` on [path]. A directory that npm adds does not count, such as `node_modules/.bin`: the daemon does
 * not get it.
 */
async function codexOnPath(path) {
  for (const directory of path.split(delimiter).filter(item => isAbsolute(item))) {
    if (npmPathEntry(directory)) continue
    if (await executable(join(directory, 'codex'))) return join(directory, 'codex')
  }
  return undefined
}

/**
 * Checks what Megachat needs at run time, at the places that `CentralConfigurationService` and the shims use. Each
 * result is one line. The checks never print the output of Central or of the key helper of Claude Code. [binaries]
 * holds the platform binaries that npm installed with the agents. The checks pass when the platform and Central pass
 * and a child agent is ready: Claude with a binary and a key, or Codex with a binary. A Claude child gets its key from
 * the Central entry of Claude Code, else from the route of pi in Central.
 */
async function checks({ configuration, platform, path, binaries }) {
  const lines = []
  const platformPassed = platform === 'darwin'
  lines.push(platformPassed ? message('install.macos') : message('install.platform', platform))
  let centralPassed = false
  const cli = await configuration.resolveCli()
  if (!cli.executable) lines.push(message('install.centralMissing', configuration.central))
  else {
    try {
      await configuration.pi()
      centralPassed = true
      lines.push(message('install.central'))
    }
    catch { lines.push(message('install.centralFailed')) }
  }
  const userClaude = await executable(configuration.claude)
  lines.push(userClaude ? message('install.claude', configuration.claude)
    : binaries.claude ? message('install.claudeBundled', configuration.claude) : message('install.claudeMissing', configuration.claude))
  let claudeKey = false
  try {
    const { source, fallback } = await configuration.claudeConfiguration()
    claudeKey = true
    const key = source === 'settings' ? 'install.claudeKey' : fallback === 'helper' ? 'install.claudeKeyHelper' : 'install.claudeKeyPi'
    lines.push(message(key, configuration.settings, configuration.keyHelperTimeout / 1000))
  }
  catch { lines.push(message('install.claudeCentral')) }
  const codex = await codexOnPath(path)
  lines.push(codex ? message('install.codex', codex) : binaries.codex ? message('install.codexBundled') : message('install.codexMissing'))
  const claudeReady = (userClaude || binaries.claude !== undefined) && claudeKey
  const codexReady = codex !== undefined || binaries.codex !== undefined
  return { lines, passed: platformPassed && centralPassed && (claudeReady || codexReady) }
}

/**
 * The start of Megachat when Air has the registry agent [REGISTRY_AGENT]. In a git checkout, it adds the overlay entry
 * that starts [entry] for that agent. Then it removes the `acp.json` entry that an `install` wrote ([ownEntry]), with a
 * backup. Another entry stays: Megachat asks in Air about it. It prints one line for each result and the summary line,
 * and gives true when the start is in place. A failed overlay entry keeps the `acp.json` entry.
 */
async function registryStart({ path, entry, checkout, environment, print, pasted }) {
  const now = new Date()
  let placed = true
  let summary = message('install.summary.registry')
  if (checkout) {
    const overlay = overlayPath(environment)
    const local = overlayEntry(entry)
    const pastedLocal = value => `"${REGISTRY_AGENT}": ${JSON.stringify(value)}`
    const result = await writeOverlayEntry(overlay, local, now)
    switch (result.status) {
      case 'created': print(message('install.overlayCreated', overlay)); break
      case 'added': print(message('install.overlayAdded', overlay, result.backup)); break
      case 'same': print(message('install.overlaySame', overlay)); break
      case 'different': print(message('install.overlayDifferent', overlay)); print(pastedLocal(result.existing)); print(message('install.overlayEntry')); print(pastedLocal(local)); break
      default: print(message('install.overlayUnreadable', overlay)); print(pastedLocal(local))
    }
    placed = ['created', 'added', 'same'].includes(result.status)
    summary = message(placed ? 'install.summary.overlay' : 'install.summary.failed', overlay)
  }
  if (placed) {
    const removal = await removeEntry(path, now, ownEntry)
    if (removal.status === 'removed') summary = `${summary} ${message('install.summary.removed', path, removal.backup)}`
    if (removal.status === 'different') { print(message('install.acpDifferent', path)); print(pasted(removal.existing)) }
    if (removal.status === 'unreadable') print(message('install.acpUnreadable', path))
  }
  print(summary)
  return placed
}

/**
 * The command `install`: checks the machine and adds the entry `Megachat` to `acp.json`. When `installed.json` of Air
 * has the registry agent, it writes no entry and removes its earlier entry instead (see [registryStart]). In a git checkout, the entry
 * starts the checkout with the Node.js of this process. In each other copy, the entry is [RELEASE_ENTRY], and it
 * replaces an [earlierEntry] or an [entryWithoutTimeLimits]. The command prints one line for each result, then the lines
 * about the IDE build, the network and npx, then the version and the directory of this copy. It returns 0 only when the
 * entry is in place and the checks passed. The lines about the IDE build and the network do not change it. Before the
 * line about the IDE build, one summary line starts with "Next step" and names the case that the install took. A test can
 * pass its own [configuration] and [binaries]. The default [configuration] writes no log line: each check prints one
 * plain line, and a log line of a failure has the frames of the stack.
 */
export async function install({ environment = process.env, platform = process.platform, print = line => process.stdout.write(`${line}\n`),
  root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, ''),
  configuration = new CentralConfigurationService({ environment, log: () => {} }), binaries = bundledBinaries() } = {}) {
  const { lines, passed } = await checks({ configuration, platform, path: environment.PATH ?? '', binaries })
  for (const line of lines) print(line)
  const path = acpConfigPath(environment)
  const checkout = gitCheckout(root)
  const entry = checkout ? { command: await stableNodePath({ path: environment.PATH ?? '', platform }), args: [join(root, 'bin', 'megachat.mjs'), 'acp'] }
    : RELEASE_ENTRY
  const pasted = value => `"${ENTRY}": ${JSON.stringify(value)}`
  // When Air has the registry agent, an entry gives a second row of the same conversation, so the install writes none.
  const registry = await registryAgent(installedAgentsPath(environment, platform)) === 'installed'
  const result = registry ? { status: 'registry', placed: await registryStart({ path, entry, checkout, environment, print, pasted }) }
    : await writeEntry(path, entry, new Date(), checkout ? () => false : existing => earlierEntry(existing) || entryWithoutTimeLimits(existing))
  switch (result.status) {
    case 'created': print(message('install.created', path)); break
    case 'added': print(message('install.added', path, result.backup)); break
    case 'replaced':
      print(message(earlierEntry(result.existing) ? 'install.replaced' : 'install.replacedEarlier', path, result.backup))
      print(pasted(result.existing))
      break
    case 'same': print(message('install.same', path)); break
    case 'different': print(message('install.different', path)); print(pasted(result.existing)); print(message('install.entry')); print(pasted(entry)); break
    case 'registry': break
    default: print(message('install.unreadable', path)); print(pasted(entry))
  }
  const placed = registry ? result.placed : ['created', 'added', 'replaced', 'same'].includes(result.status)
  if (!registry) print(message(placed ? 'install.summary.entry' : 'install.summary.failed', path))
  // Nothing in a terminal tells which IDE build starts the entry, so this line only names the need.
  print(message('install.air'))
  if (checkout) print(message('install.copy', root, megachatVersion()))
  else {
    if (placed && !registry) {
      print(message('install.network'))
      print(message('install.ide'))
    }
    print(message('install.release', root, megachatVersion()))
  }
  // An exit code 1 always has a reason on the screen: the lines above name each failed check.
  if (!(passed && placed)) print(message('install.failed'))
  return passed && placed ? 0 : 1
}

/** The longest wait of `uninstall` for the answer of `/health`. A daemon that does not answer in this time counts as gone. */
const HEALTH_TIMEOUT_MS = 2000

/** The client of the daemon of the state directory [directory], or `undefined` when no daemon answers `/health`. */
async function runningDaemon(directory) {
  try {
    const client = await DaemonClient.connect(directory)
    client.health = await client.json('/health', undefined, AbortSignal.timeout(HEALTH_TIMEOUT_MS))
    return client
  }
  catch { return undefined }
}

/** One line for the turn and one line for each child run that is not in a final state, from the `/state` [state]. */
async function workLines(state) {
  // The module of the state is large, and only this check needs it. So each other command does not load it.
  const { terminalStates } = await import('./MegachatState.mjs')
  return [...(state.current ? [message('uninstall.busyTurn')] : []),
    ...Object.values(state.runs ?? {}).filter(run => !terminalStates.has(run.status))
      .map(run => message('uninstall.busyRun', run.id, run.agent ?? 'claude', run.status, run.title ?? ''))]
}

/**
 * The command `uninstall`: removes the entry `Megachat` that an `install` wrote from `acp.json`, then stops the daemon
 * of the state directory [directory]. First it reads `acp.json`: another entry or an unreadable file ends the command,
 * and the daemon continues to run. Then it refuses while the daemon runs a turn or a child run. The entry goes before
 * the stop, so an IDE that reads the file again does not start a new daemon. The command starts no daemon and writes no
 * file of the state directory. It prints the result, the state line, the reason of a failure, the line about the
 * switch of Air, and the version and the directory of this copy. It returns 0 only when the file holds no entry
 * `Megachat` and no daemon runs. A test can pass a short [stopTimeoutMs].
 */
export async function uninstall({ environment = process.env, directory, print = line => process.stdout.write(`${line}\n`),
  root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, ''), now = () => new Date(), stopTimeoutMs = STOP_WAIT_MS } = {}) {
  const path = acpConfigPath(environment)
  let client
  let gone = false
  let failed = false
  // The result of the file. It gives true when the file holds no entry `Megachat`.
  const reported = result => {
    switch (result.status) {
      case 'removed': print(message('uninstall.removed', path, result.backup)); return true
      case 'absent': print(message(client ? 'uninstall.absent' : 'uninstall.notInstalled', path)); return true
      case 'different': print(message('uninstall.different', path)); print(`"${ENTRY}": ${JSON.stringify(result.existing)}`); return false
      default: print(message('uninstall.unreadable', path)); return false
    }
  }
  const found = await findEntry(path, ownEntry)
  if (found.status === 'different' || found.status === 'unreadable') failed = !reported(found)
  else {
    client = await runningDaemon(directory)
    const work = client ? await workLines(await client.json('/state')) : []
    if (work.length > 0) {
      print(message('uninstall.busy', path))
      for (const line of work) print(line)
      failed = true
    }
    else {
      // The overlay entry of a checkout goes too. An overlay entry of the user is not a part of Megachat, so it stays.
      const overlay = overlayPath(environment)
      const local = await removeOverlayEntry(overlay, now())
      if (local.status === 'removed') print(message('uninstall.overlayRemoved', overlay, local.backup))
      // After the removal of the overlay entry, Megachat was installed, so the line of a missing entry is `absent`.
      if (local.status === 'removed' && found.status === 'absent') print(message('uninstall.absent', path))
      gone = local.status === 'removed' && found.status === 'absent' ? true
        : reported(found.status === 'ours' ? await removeEntry(path, now(), ownEntry) : found)
      failed = !gone
      if (gone && client) {
        try { await client.json('/shutdown', {}) }
        catch { /* The daemon may close the connection while it stops. */ }
        if (await processEnded(client.health.pid, stopTimeoutMs)) print(message('uninstall.stopped', client.health.pid))
        else {
          print(message('uninstall.stopTimeout', client.health.pid, stopTimeoutMs / 1000))
          failed = true
        }
      }
    }
  }
  if (gone && existsSync(directory)) print(message('uninstall.state', directory))
  // An exit code 1 always has a reason on the screen.
  if (failed) print(message('uninstall.failed'))
  print(message('uninstall.switch'))
  print(message('uninstall.release', root, megachatVersion()))
  return failed ? 1 : 0
}
