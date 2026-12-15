import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { googleVertexApi } from '@earendil-works/pi-ai/api/google-vertex.lazy'
import { GOOGLE_VERTEX_MODELS } from '@earendil-works/pi-ai/providers/google-vertex.models'
import { logEvent, logFailure, MegachatError, requireCondition } from './messages.mjs'
import { KnownSecrets } from './SessionText.mjs'
import { DEFAULT_CLAUDE_MODEL, GEMINI_PROVIDER, modelRef } from './Settings.mjs'

const execute = promisify(execFile)

/** The directory of the `codex` shim. Central starts `codex` of the `PATH`, so this directory comes first there. */
const BIN = fileURLToPath(new URL('../bin/', import.meta.url))

/**
 * The time limit of the key helper of the Central entry of Claude Code, in milliseconds. That helper,
 * `central proxy start --ensure-updated --caller agent --return-key`, starts the proxy of Central and checks for an
 * update of Central. On a clean Mac, its first run after `central login` and `central add claude-code` took more than
 * 10 seconds, and later runs took 1 to 2 seconds. A shorter limit stops that first run, and a Claude child then gets
 * the key of the pi route.
 */
export const KEY_HELPER_TIMEOUT_MS = 60000

/** Whether the path is a file that the user can run. */
export async function executableFile(path) {
  try {
    await access(path, constants.X_OK)
    return (await stat(path)).isFile()
  }
  catch { return false }
}

/** The command syntax of Air CLI 3.0.0 and later (`agents run`, `agents add`, `gateway start`). */
const V3_SYNTAX = Object.freeze({ generation: 3, runArgs: ['agents', 'run'], addArgs: ['agents', 'add'], proxyArgs: ['gateway', 'start'] })
/** The command syntax of Central CLI and Air CLI before 3.0.0 (`run`, `add`, `proxy start`). */
const V2_SYNTAX = Object.freeze({ generation: 2, runArgs: ['run'], addArgs: ['add'], proxyArgs: ['proxy', 'start'] })
/** The time limit of `--version` when Megachat checks which CLI generation a binary supports, in milliseconds. */
const VERSION_TIMEOUT_MS = 5000

/**
 * Reads the `--version` output of Air CLI or Central CLI, such as `air 3.2.0 (...)` or `central 2.5.0 (...)`.
 * Gives `{ flavor, version, major }` when the text names a known CLI version, else `undefined`.
 */
export function parseCliVersion(text) {
  const match = String(text ?? '').trim().match(/^(?:jetbrains\s+)?(air|central)(?:\s+cli)?(?:\s+version)?\s+v?(\d+)\.(\d+)(?:\.(\d+))?/i)
  if (!match) return undefined
  const flavor = match[1].toLowerCase()
  const major = Number(match[2])
  const version = match[4] !== undefined ? `${match[2]}.${match[3]}.${match[4]}` : `${match[2]}.${match[3]}`
  return { flavor, version, major }
}

function syntaxFor(parsed, command) {
  if (parsed) return parsed.major >= 3 ? V3_SYNTAX : V2_SYNTAX
  const name = basename(command).toLowerCase()
  return name === 'air' || name === 'air.exe' ? V3_SYNTAX : V2_SYNTAX
}

function alternateSyntax(syntax) {
  return syntax.generation >= 3 ? V2_SYNTAX : V3_SYNTAX
}

/** Whether the error output comes from the Central compatibility stub that Air CLI 3.x installs. */
function isRenamedStub(error) {
  return /central cli has been renamed to air cli/i.test(`${error?.stderr ?? ''}\n${error?.stdout ?? ''}`)
}

/** Whether the error output shows that the CLI rejected the subcommand name (for example `run` vs `agents run`). */
function isUnknownCommandError(error) {
  if (!error || error.killed || typeof error.code !== 'number') return false
  return /\b(?:unknown|unrecognized|invalid)\s+(?:sub)?command\b/i.test(`${error.stderr ?? ''}\n${error.stdout ?? ''}`)
}

function syncExecutable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  }
  catch { return false }
}

/** A short fingerprint of a file on disk, so a live CLI upgrade invalidates the cached choice. */
async function fileFingerprint(path) {
  try {
    const info = await stat(path)
    if (!info.isFile()) return 'not-file'
    let executable = false
    try { await access(path, constants.X_OK); executable = true }
    catch { /* Not executable. */ }
    return `${executable ? 'x' : '-'}:${info.ino}:${info.size}:${info.mtimeMs}`
  }
  catch { return 'missing' }
}

const PROBE_RANK = { missing: 0, stub: 1, fallback: 2, unverified: 3, verified: 4 }

/**
 * Checks one candidate binary (`air` or `central`) and reads its `--version` output to pick the command syntax of its
 * generation (`agents run` for v3 and later, `run` for earlier versions). Never logs or keeps secret values.
 */
async function probeCli(command, { env, signal } = {}) {
  if (!await executableFile(command)) {
    const syntax = syntaxFor(undefined, command)
    return { command, ...syntax, flavor: syntax.generation >= 3 ? 'air' : 'central', version: undefined, major: undefined,
      status: 'missing', executable: false, verified: false, stub: false }
  }
  try {
    const { stdout } = await execute(command, ['--version'], { env, timeout: VERSION_TIMEOUT_MS, maxBuffer: 16384, signal })
    const parsed = parseCliVersion(stdout)
    const syntax = syntaxFor(parsed, command)
    return { command, ...syntax, flavor: parsed?.flavor ?? (syntax.generation >= 3 ? 'air' : 'central'),
      version: parsed?.version, major: parsed?.major,
      status: parsed ? 'verified' : 'unverified', executable: true, verified: parsed !== undefined, stub: false }
  }
  catch (error) {
    if (signal?.aborted) throw signal.reason
    const stub = isRenamedStub(error)
    const syntax = syntaxFor(undefined, command)
    return { command, ...syntax, flavor: syntax.generation >= 3 ? 'air' : 'central', version: undefined, major: undefined,
      status: stub ? 'stub' : 'fallback', executable: true, verified: false, stub }
  }
}

/**
 * The platform binaries that npm installed with the agents of Megachat: the `claude` binary of the SDK of the Claude
 * agent, and the launcher `codex.js` of the Codex of the Codex agent. A value is `undefined` when the module system
 * does not find the binary, such as in the bundle, which holds no agent. A child uses such a binary only when the
 * user has no Claude Code at `~/.local/bin/claude` or no `codex` on the `PATH`.
 */
export function bundledBinaries() {
  return { claude: bundledClaude(), codex: bundledCodex() }
}

/** The candidates follow `claudeCliPath()` of `claude-agent-acp`, which starts this binary without `CLAUDE_CODE_EXECUTABLE`. */
function bundledClaude() {
  try {
    const sdk = createRequire(import.meta.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js')).resolve('@anthropic-ai/claude-agent-sdk')
    const extension = process.platform === 'win32' ? '.exe' : ''
    const names = process.platform === 'linux' ? [`linux-${process.arch}`, `linux-${process.arch}-musl`] : [`${process.platform}-${process.arch}`]
    for (const name of names) {
      try { return createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${name}/claude${extension}`) }
      catch { /* The next candidate. */ }
    }
  }
  catch { /* No Claude agent of npm. */ }
  return undefined
}

/** `codex.js` finds the binary in the package of the platform, else in its own `vendor` directory. */
function bundledCodex() {
  try {
    const launcher = createRequire(import.meta.resolve('@agentclientprotocol/codex-acp/dist/index.js')).resolve('@openai/codex/bin/codex.js')
    const platform = process.platform === 'android' ? 'linux' : process.platform
    try { createRequire(launcher).resolve(`@openai/codex-${platform}-${process.arch}/package.json`) }
    catch { if (!existsSync(join(dirname(launcher), '..', 'vendor'))) return undefined }
    return launcher
  }
  catch { return undefined }
}

/** The IDs of the models of the Google route of Central that Megachat offers. */
const GEMINI_MODEL_IDS = ['gemini-4-neon']
/**
 * The models of the Google route of Central, `google-vertex` in the output of `central run pi`: the definitions of the
 * registry of pi-ai for [GEMINI_MODEL_IDS], with their context window, output limit, prices and reasoning levels. Gemini
 * 4 Neon has the levels `low`, `medium`, `high` and `xhigh`. The route of Central accepts the model ID `gemini-4-neon`
 * and the level `XHIGH`: requests on 2026-12-08 and 2026-12-09 got an answer (see `docs/manual-checks.md`). The other
 * models of the registry are not in the list, because no check showed that the route accepts them.
 */
export const GEMINI_MODELS = Object.values(GOOGLE_VERTEX_MODELS).filter(model => GEMINI_MODEL_IDS.includes(model.id))

/**
 * The variable that gives the path of a Junie executable. Without it, Megachat takes `junie` of the `PATH`, then the
 * newest Junie that a JetBrains IDE or Air installed from the ACP registry (see [findJunie]).
 */
export const JUNIE_VARIABLE = 'MEGACHAT_JUNIE'
/** The variable that tells the shim `bin/junie` which Junie to start. */
export const JUNIE_PATH_VARIABLE = 'MEGACHAT_JUNIE_PATH'

/** Compares two version names such as `4231.4.0` part by part, as numbers. */
const compareVersions = (left, right) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] || 0) - (b[index] || 0)
    if (difference) return difference
  }
  return 0
}

/**
 * The directories in which a JetBrains IDE and Air keep the agents of the ACP registry, one for each product, such as
 * `IntelliJIdea2027.1`. Each one holds `acp-agents/junie/<version>/junie` after the install of Junie.
 */
export function jetbrainsCaches(home = homedir(), platform = process.platform, environment = process.env) {
  if (platform === 'darwin') return [join(home, 'Library/Caches/JetBrains')]
  if (platform === 'win32') return environment.LOCALAPPDATA ? [join(environment.LOCALAPPDATA, 'JetBrains')] : []
  return [join(environment.XDG_CACHE_HOME || join(home, '.cache'), 'JetBrains')]
}

/**
 * The Junie executable of a child: the path of `MEGACHAT_JUNIE`, else the first `junie` of the `PATH` outside the
 * directory `bin` of Megachat, else the newest `acp-agents/junie/<version>/junie` of [caches]. `undefined` when no
 * file is found that the user can run.
 */
export async function findJunie({ environment = process.env, caches = jetbrainsCaches(homedir(), process.platform, environment) } = {}) {
  const name = process.platform === 'win32' ? 'junie.exe' : 'junie'
  const explicit = environment[JUNIE_VARIABLE]?.trim()
  if (explicit) return await executableFile(explicit) ? explicit : undefined
  const bin = BIN.replace(/[/\\]$/, '')
  for (const directory of (environment.PATH ?? '').split(delimiter).filter(Boolean)) {
    if (directory.replace(/[/\\]$/, '') === bin) continue
    if (await executableFile(join(directory, name))) return join(directory, name)
  }
  const found = []
  for (const cache of caches) {
    let products = []
    try { products = await readdir(cache) }
    catch { continue }
    for (const product of products) {
      let versions = []
      try { versions = await readdir(join(cache, product, 'acp-agents', 'junie')) }
      catch { continue }
      for (const version of versions.filter(item => /^\d+(\.\d+)*$/.test(item))) {
        const file = join(cache, product, 'acp-agents', 'junie', version, name)
        if (await executableFile(file)) found.push({ version, file })
      }
    }
  }
  return found.sort((left, right) => compareVersions(right.version, left.version) || left.file.localeCompare(right.file))[0]?.file
}

/** The IDE passes the ACP command of its installed Claude and Codex agents in these variables. */
export const CLAUDE_ACP_VARIABLE = 'MEGACHAT_CLAUDE_ACP'
export const CODEX_ACP_VARIABLE = 'MEGACHAT_CODEX_ACP'

/**
 * The variables of the daemon that a Claude child does not get. The key and the base URL of Central replace the first
 * three. The next four send Claude Code past the route of Central. The last three mark the Claude Code session that
 * started the daemon, not the terminal of the user.
 */
export const CLAUDE_DROPPED_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']
/** A variable of Claude Code. A Codex child gets none, because Codex reads only its own configuration. */
const claudeVariable = name => name.startsWith('ANTHROPIC_') || name.startsWith('CLAUDE_') || name === 'CLAUDECODE'

/**
 * Reads an agent command: a JSON array `[command, ...args]`, a JSON object `{ command, args, env, cwd }`, or one executable
 * path. An unset or blank value gives `undefined`, so the caller uses the agent that npm installed with Megachat.
 */
export function agentCommand(value) {
  if (value === undefined || value.trim() === '') return undefined
  let parsed
  try { parsed = JSON.parse(value) }
  catch { return { command: value, args: [], env: {} } }
  if (typeof parsed === 'string') return { command: parsed, args: [], env: {} }
  const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string')
  if (Array.isArray(parsed)) {
    requireCondition(parsed.length > 0 && strings(parsed), 'agentCommand')
    return { command: parsed[0], args: parsed.slice(1), env: {} }
  }
  requireCondition(typeof parsed?.command === 'string' && parsed.command.length > 0 && (parsed.args === undefined || strings(parsed.args))
    && (parsed.env === undefined || (typeof parsed.env === 'object' && Object.values(parsed.env).every(item => typeof item === 'string')))
    && (parsed.cwd === undefined || typeof parsed.cwd === 'string'), 'agentCommand')
  return { command: parsed.command, args: parsed.args ?? [], env: parsed.env ?? {}, ...(parsed.cwd ? { cwd: parsed.cwd } : {}) }
}

/**
 * Asks the model for thinking blocks without text. The chat never shows the thinking. With the display `summarized`,
 * which pi-ai sends by default, the API sends the text of a reply only after the summary of the thinking. So the first
 * part of each reply arrives as one chunk, and a short reply arrives whole at its end. The thinking itself and its cost
 * stay the same. The function wraps the payload hook of Pi Durable, so the hook still sees and changes each request.
 */
const omitThinkingText = onPayload => async (params, model) => {
  const payload = (await onPayload?.(params, model)) ?? params
  return payload.thinking?.display === undefined ? payload : { ...payload, thinking: { ...payload.thinking, display: 'omitted' } }
}

/**
 * The cause of a failed `central run pi`. The error of `execFile` has the code `ENOENT` when the command does not
 * exist. Each other failure, such as an exit code, the time limit, or a configuration that Megachat cannot use, has the
 * cause `central_command`. The message of the error is not read: it holds the output of the command.
 */
export function commandCause(error) {
  return error?.code === 'ENOENT' ? 'central_missing' : 'central_command'
}

/**
 * The cause of a model request without a response. Only the code of the deepest cause that has a code is read. The code
 * `ECONNREFUSED` always means the local proxy of Central, because `validateBaseUrl` accepts only an address of
 * `127.0.0.1`. Each other error, such as a reset connection or the time limit of the stream, has the cause
 * `central_unreachable`.
 */
export function requestCause(error) {
  let code = error?.code
  for (let next = error?.cause, depth = 0; next !== null && typeof next === 'object' && depth < 5; next = next.cause, depth++) code = next.code ?? code
  return code === 'ECONNREFUSED' ? 'central_proxy' : 'central_unreachable'
}

/**
 * Writes a log line for each model request through Central that fails: a request without a response, or a response
 * with an HTTP error status. The provider turns the error into a text that the user does not see, and that text can
 * hold the address of Central. So the line has only the name and the code of the error, or the status. A stop of the
 * request by its caller, such as a cancel of the user, is no failure. [record] gets the cause of a request without a
 * response, and the cause `central_refused` for the status 401 or 403. Another status, such as 429 or 529, has no
 * cause of Central: a new message can work.
 */
export const logFailedRequests = (fetch = globalThis.fetch, signal, record = () => {}) => async (input, init) => {
  let response
  try { response = await fetch(input, init) }
  catch (error) {
    if (!signal?.aborted) {
      logFailure('log.model', error)
      record(requestCause(error))
    }
    throw error
  }
  if (!response.ok) {
    logEvent('log.model.status', response.status)
    if (response.status === 401 || response.status === 403) record('central_refused')
  }
  return response
}

/**
 * Gives a model without the fallback models of the registry. The Central proxy refuses a request with the field
 * `fallbacks` (HTTP status 400). pi-ai adds that field and the beta `server-side-fallback-2026-07-01` to each request
 * of a model with `compat.allowedFallbackModels`, for example Claude Fable 5.2 and Fable 5. The registry keeps the
 * model as it is, so the list and the prices of the models stay the same.
 */
const withoutFallbacks = model => {
  if (!model?.compat?.allowedFallbackModels) return model
  const { allowedFallbackModels, ...compat } = model.compat
  return { ...model, compat }
}

export class CentralConfigurationService {
  #candidates
  #resolvedCli
  #resolvedFingerprint
  #probing

  constructor({ air, central, claude = join(homedir(), '.local/bin/claude'),
    settings = join(homedir(), '.claude/settings.json'), environment = process.env, keyHelperTimeout = KEY_HELPER_TIMEOUT_MS,
    log = logFailure } = {}) {
    if (air === undefined && central === undefined) {
      this.air = join(homedir(), '.local/bin/air')
      this.central = join(homedir(), '.local/bin/central')
      this.#candidates = [this.air, this.central]
    }
    else if (air !== undefined && central !== undefined) {
      this.air = air
      this.central = central
      this.#candidates = [air, central]
    }
    else if (air !== undefined) {
      this.air = air
      this.central = air
      this.#candidates = [air]
    }
    else {
      this.air = undefined
      this.central = central
      this.#candidates = [central]
    }
    this.claude = claude
    this.settings = settings
    this.environment = environment
    this.keyHelperTimeout = keyHelperTimeout
    /** Writes one line about a failure of Central. `install` gives a function that writes nothing: it prints its own line. */
    this.log = log
    /**
     * The exact key and base URL of each Central configuration that this service read. The secret filter of the
     * transcripts and of the session index removes them. They stay in the memory only.
     */
    this.secrets = new KnownSecrets()
    /**
     * The cause code of the last failure of Central, and its time: `{ cause, at }`. A successful request and a
     * failure without a cause of Central do not change it, so the reader compares its time with the start of a turn.
     * It stays in the memory only.
     */
    this.lastFailure = undefined
  }

  /** Records the cause code [cause] of a failure of Central at this time. */
  recordFailure(cause) {
    this.lastFailure = { cause, at: Date.now() }
  }

  /** The ordered CLI candidate paths that this service tries (`air` first, then `central`). */
  cliPaths() {
    return [...this.#candidates]
  }

  /**
   * The `PATH` of a process of Megachat with the directories of the Air and Central commands first. The key helper that
   * `central add claude-code` or `air agents add claude-code` writes calls `central` or `air` by its bare name, and the
   * installer does not put `~/.local/bin` on the `PATH`.
   */
  centralPath(path = process.env.PATH) {
    const directories = [...new Set(this.#candidates.map(command => dirname(command)))]
    return [...directories, path].filter(Boolean).join(delimiter)
  }

  async #fingerprint() {
    return (await Promise.all(this.#candidates.map(fileFingerprint))).join('|')
  }

  /**
   * Selects the active CLI binary and its command syntax (`agents run` for v3+, `run` for earlier versions). Prefers
   * Air CLI when present and working, and falls back to Central CLI when Air CLI is missing, broken or belongs to
   * another tool. Re-probes automatically when any candidate file changes on disk.
   */
  async resolveCli(signal) {
    const fingerprint = await this.#fingerprint()
    if (this.#resolvedCli && this.#resolvedFingerprint === fingerprint) return this.#resolvedCli
    const probe = async () => {
      const env = { ...process.env, PATH: this.centralPath() }
      let best
      for (const command of this.#candidates) {
        const result = await probeCli(command, { env, signal })
        if (result.status === 'verified') { best = result; break }
        if (!best || PROBE_RANK[result.status] > PROBE_RANK[best.status]) best = result
      }
      this.#resolvedCli = best
      this.#resolvedFingerprint = await this.#fingerprint()
      return best
    }
    if (signal) return probe()
    this.#probing ??= probe().finally(() => { this.#probing = undefined })
    return this.#probing
  }

  /** Synchronous fallback choice for [codexAppServerLaunch] before [resolveCli] has run. */
  #syncCli() {
    if (this.#resolvedCli) return this.#resolvedCli
    for (const command of this.#candidates) {
      if (syncExecutable(command)) return { command, ...syntaxFor(undefined, command) }
    }
    const command = this.#candidates[0]
    return { command, ...syntaxFor(undefined, command) }
  }

  async #runPi(command, runArgs, route, signal) {
    const result = await execute(command, [...runArgs, 'pi'], {
      env: { ...process.env, PATH: `${BIN}${delimiter}${this.centralPath()}` },
      timeout: 15000, maxBuffer: 128000, signal,
    })
    const configuration = JSON.parse(result.stdout)[route]
    this.validate(configuration)
    return configuration
  }

  /**
   * Tries [candidate] with its detected syntax, and retries the alternate run syntax (`agents run` <-> `run`) when the
   * binary rejects the subcommand name.
   */
  async #tryPiCandidate(candidate, route, signal) {
    try {
      const configuration = await this.#runPi(candidate.command, candidate.runArgs, route, signal)
      return { ok: true, configuration, cli: candidate }
    }
    catch (error) {
      if (signal?.aborted) throw signal.reason
      if (isUnknownCommandError(error)) {
        const alternate = alternateSyntax(candidate)
        try {
          const configuration = await this.#runPi(candidate.command, alternate.runArgs, route, signal)
          return { ok: true, configuration, cli: { ...candidate, ...alternate } }
        }
        catch (alternateError) {
          if (signal?.aborted) throw signal.reason
          return { ok: false, error: alternateError, stub: isRenamedStub(alternateError) }
        }
      }
      return { ok: false, error, stub: isRenamedStub(error) }
    }
  }

  /**
   * The key and the base URL of the [route] of pi in Air CLI or Central CLI: `anthropic`, or `google-vertex` for the
   * Gemini models. Tries the preferred CLI first and falls back to the remaining candidate on any failure.
   */
  async pi(signal, route = 'anthropic') {
    const errors = []
    try {
      const env = { ...process.env, PATH: this.centralPath() }
      let primary
      if (this.#candidates.length === 1) {
        const command = this.#candidates[0]
        const fingerprint = await this.#fingerprint()
        primary = this.#resolvedCli && this.#resolvedFingerprint === fingerprint
          ? this.#resolvedCli
          : { command, ...syntaxFor(undefined, command), executable: true, verified: false, stub: false }
      }
      else {
        primary = await this.resolveCli(signal)
      }
      const attempt = await this.#tryPiCandidate(primary, route, signal)
      if (attempt.ok) {
        this.#resolvedCli = attempt.cli
        this.#resolvedFingerprint = await this.#fingerprint()
        this.remember(attempt.configuration)
        return attempt.configuration
      }
      errors.push(attempt)
      for (const command of this.#candidates) {
        if (command === primary.command) continue
        if (!existsSync(command)) continue
        const fallback = await probeCli(command, { env, signal })
        const next = await this.#tryPiCandidate(fallback, route, signal)
        if (next.ok) {
          this.#resolvedCli = next.cli
          this.#resolvedFingerprint = await this.#fingerprint()
          this.remember(next.configuration)
          return next.configuration
        }
        errors.push(next)
      }
      this.#resolvedCli = undefined
      this.#resolvedFingerprint = undefined
      // Prefer a real execution error over a missing fallback binary or the Central rename stub.
      const chosen = errors.find(item => item.error?.code !== 'ENOENT' && !item.stub)
        ?? errors.find(item => item.error?.code !== 'ENOENT')
        ?? errors[0]
      throw chosen.error
    }
    catch (error) {
      if (signal?.aborted) throw signal.reason
      // The error of the command holds its output, and that can hold the key. The log gets no message of an error.
      this.log('log.central.main', error)
      this.recordFailure(commandCause(error))
      throw new MegachatError('central')
    }
  }

  validate(configuration) {
    requireCondition(configuration && typeof configuration.apiKey === 'string' && configuration.apiKey.trim().length > 0, 'central')
    this.validateBaseUrl(configuration.baseUrl)
  }

  /** A base URL of Central is an address of the local proxy, with a path under `/wire/`. */
  validateBaseUrl(baseUrl) {
    const url = new URL(baseUrl)
    requireCondition(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.search && !url.hash, 'central')
    requireCondition(url.pathname.startsWith('/wire/'), 'central')
  }

  /**
   * Gives the secret filter the exact values of a valid configuration: the key, the base URL, and the path segment
   * after `/wire/`, which holds the key of Central. A configuration can change while the daemon runs, so each read adds
   * its values, and the earlier values stay.
   */
  remember({ baseUrl, apiKey }) {
    const segment = new URL(baseUrl).pathname.slice('/wire/'.length).split('/')[0]
    let decoded
    try { decoded = decodeURIComponent(segment) }
    catch { decoded = segment }
    this.secrets.add(apiKey, apiKey.trim(), baseUrl, baseUrl.replace(/\/+$/, ''), segment, decoded)
  }

  models() {
    const models = createModels()
    const provider = anthropicProvider()
    const omitted = options => ({ ...options, onPayload: omitThinkingText(options?.onPayload),
      fetch: logFailedRequests(options?.fetch, options?.signal, cause => this.recordFailure(cause)) })
    models.setProvider({
      ...provider,
      auth: { apiKey: { name: 'JetBrains Central', resolve: async ({ signal }) => {
        const { baseUrl, apiKey } = await this.pi(signal)
        return { auth: { baseUrl, apiKey }, source: 'JetBrains Central' }
      } } },
      stream: (model, context, options) => provider.stream(withoutFallbacks(model), context, omitted(options)),
      streamSimple: (model, context, options) => provider.streamSimple(withoutFallbacks(model), context, omitted(options)),
    })
    // The Vertex adapter of pi-ai refuses a fetch of its own, so the requests of Gemini get no log line of [logFailedRequests].
    models.setProvider(createProvider({
      id: GEMINI_PROVIDER, name: 'Google through JetBrains Central', models: GEMINI_MODELS, api: googleVertexApi(),
      auth: { apiKey: { name: 'JetBrains Central', resolve: async ({ signal }) => {
        const { baseUrl, apiKey } = await this.pi(signal, 'google-vertex')
        return { auth: { baseUrl, apiKey }, source: 'JetBrains Central' }
      } } },
    }))
    return models
  }

  /**
   * The key and the base URL of a Claude child, and their source. The source `settings` is the Central entry of the
   * settings of Claude Code, which `central add claude-code` writes. Else the source is `pi`: the configuration of the
   * main agent from `central run pi`, on the route of pi in Central. Then `fallback` gives the reason: `entry` when
   * the settings have no valid Central entry, `helper` when the entry is there but its key helper failed, did not end
   * in [keyHelperTimeout] or gave no key. The log gets one line for the fallback, with no message of the error,
   * because the output of the key helper can hold the key.
   */
  async claudeConfiguration() {
    let fallback = 'entry'
    try {
      const settings = JSON.parse(await readFile(this.settings, 'utf8'))
      const baseUrl = settings.env?.ANTHROPIC_BASE_URL
      requireCondition(typeof settings.apiKeyHelper === 'string', 'central')
      this.validateBaseUrl(baseUrl)
      fallback = 'helper'
      const result = await execute('/bin/sh', ['-c', settings.apiKeyHelper], { timeout: this.keyHelperTimeout, maxBuffer: 64000,
        env: { ...process.env, PATH: this.centralPath() } })
      const apiKey = result.stdout.trim()
      this.validate({ baseUrl, apiKey })
      this.remember({ baseUrl, apiKey })
      return { baseUrl, apiKey, source: 'settings' }
    }
    catch (error) {
      if (fallback === 'entry') this.log('log.central.claudeFallback', error)
      else this.log('log.central.claudeHelperFailed', error, this.keyHelperTimeout / 1000)
    }
    try {
      const { baseUrl, apiKey } = await this.pi()
      return { baseUrl, apiKey, source: 'pi', fallback }
    }
    catch (error) {
      this.log('log.central.claude', error)
      throw new MegachatError('central')
    }
  }

  /**
   * The environment of a Claude child: the environment of the daemon, as a terminal of the user gives it, without
   * `CLAUDE_DROPPED_VARIABLES`, and with the key and the base URL of Central. The child uses Claude Code at
   * `~/.local/bin/claude` when that file is there. Else no `CLAUDE_CODE_EXECUTABLE` is set, and the Claude agent starts
   * the `claude` binary of its SDK. Two variables stay for a child without a person at the terminal: no prompt
   * suggestion, because nobody reads it, and no background task, because a run ends with its prompt.
   */
  async childEnvironment() {
    const { baseUrl, apiKey } = await this.claudeConfiguration()
    const executable = await executableFile(this.claude) ? { CLAUDE_CODE_EXECUTABLE: this.claude } : {}
    return {
      ...this.baseEnvironment(name => CLAUDE_DROPPED_VARIABLES.includes(name)), ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: apiKey, ...executable, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    }
  }

  /** The Junie executable of a Junie child (see [findJunie]). A test replaces it. */
  junie() {
    return findJunie({ environment: this.environment })
  }

  /** The environment of a Codex child and of the Codex history: no variable of Claude Code. */
  codexEnvironment() {
    return this.baseEnvironment(claudeVariable)
  }

  /**
   * The environment of the daemon for a child, without each variable that [dropped] names and without each `MEGACHAT_*`
   * variable. A variable of Megachat belongs to the daemon: with `MEGACHAT_HOME`, a test of Megachat in a child would
   * reach the state of the user. The node that runs Megachat comes first on `PATH`, so the `#!/usr/bin/env node` scripts
   * of the agents find it. The directory of the Central command comes next, because Central and a key helper of Central
   * call `central` by its bare name.
   */
  baseEnvironment(dropped = () => false) {
    const environment = this.environment
    const variables = Object.fromEntries(Object.entries(environment)
      .filter(([name, value]) => value !== undefined && !name.startsWith('MEGACHAT_') && !dropped(name)))
    return { ...variables, PATH: [dirname(process.execPath), this.centralPath(environment.PATH)].join(delimiter) }
  }

  /**
   * Starts the read-only Codex app-server through the same Air or Central entry point and the same `codex` as Codex
   * runs. `MEGACHAT_CODEX_ARGS` makes `bin/codex` start the Codex of the user or of the Codex agent directly, not the
   * Codex ACP.
   */
  codexAppServerLaunch() {
    const cli = this.#syncCli()
    const env = this.codexEnvironment()
    return { command: cli.command, args: [...cli.runArgs, 'codex', '--', 'app-server', '--listen', 'stdio://'],
      env: { ...env, MEGACHAT_CODEX_ARGS: '[]', PATH: `${BIN}${delimiter}${env.PATH}` } }
  }

  /**
   * Claude runs the ACP command that the IDE passed, else the agent that npm installed with Megachat. Codex runs through
   * Air or Central, and `bin/codex` starts the Codex ACP command that the IDE passed. The module system finds the
   * installed agent: in a checkout it is in `node_modules` of the checkout, and in an installed copy it is next to the
   * copy. The model of a Claude launch goes in the options of the session. The model of the settings of Claude Code wins
   * over it, and an explicit value of `children.claudeModel` wins over both. Junie runs through Air or Central too, with
   * the shim `bin/junie` first on the `PATH`, and fails with `junieMissing` when [junie] finds no Junie.
   */
  async childLaunch(agent) {
    if (agent === 'claude') {
      const claude = agentCommand(this.environment[CLAUDE_ACP_VARIABLE]) ?? { command: process.execPath, env: {},
        args: [fileURLToPath(import.meta.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js'))] }
      return { command: claude.command, args: claude.args, ...(claude.cwd ? { cwd: claude.cwd } : {}),
        model: modelRef(DEFAULT_CLAUDE_MODEL).modelId, env: { ...claude.env, ...await this.childEnvironment() } }
    }
    if (agent === 'junie') {
      // Air or Central starts `junie` of the `PATH` with the route in `JUNIE_PROXY_CONFIG`. The shim `bin/junie` comes
      // first there, and it starts the Junie that [junie] found. Junie gets no variable of Claude Code.
      const junie = await this.junie()
      requireCondition(junie, 'junieMissing')
      const cli = await this.resolveCli()
      const env = this.codexEnvironment()
      return { command: cli.command, args: [...cli.runArgs, 'junie', '--', '--acp=true'],
        env: { ...env, [JUNIE_PATH_VARIABLE]: junie, PATH: `${BIN}${delimiter}${env.PATH}` } }
    }
    requireCondition(agent === 'codex')
    const cli = await this.resolveCli()
    const env = this.codexEnvironment()
    const codex = this.environment[CODEX_ACP_VARIABLE]
    if (codex !== undefined) agentCommand(codex)
    return { command: cli.command, args: [...cli.runArgs, 'codex', '--'],
      env: { ...env, ...(codex !== undefined ? { [CODEX_ACP_VARIABLE]: codex } : {}),
        PATH: `${BIN}${delimiter}${env.PATH}` } }
  }
}
