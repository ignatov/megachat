import { createHash } from 'node:crypto'
import { basename, dirname, join, sep } from 'node:path'
import { callText, entryOf, lineKey, readSmall, timeOf, TITLE_RANK } from './SessionLog.mjs'

/** The largest `summary.json` or `session_metadata.json` that Megachat reads for a Junie session. */
const SUMMARY_LIMIT = 256 * 1024
const METADATA_LIMIT = 64 * 1024
/** The largest `index.jsonl` that Megachat reads for fallback metadata of older Junie sessions. */
const INDEX_LIMIT = 4 * 1024 * 1024
/** The task states that end a turn of a Junie session. */
const TURN_END = new Set(['COMPLETED', 'CANCELLED', 'FAILED'])
/** The tool block statuses that hold a completed result. */
const TOOL_DONE = new Set(['COMPLETED', 'FAILED', 'FINISHED', 'CANCELLED'])

/** Parses JSON from a small file, or returns undefined when the file is missing, too large or invalid. */
async function readJson(fs, path, limit) {
  try {
    const value = JSON.parse(await readSmall(fs, path, limit))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  }
  catch { return undefined }
}

/** Reads `index.jsonl` in [root] into a map from `sessionId` to its last valid record. */
export async function readJunieIndex(fs, root) {
  const records = new Map()
  let text
  try { text = await readSmall(fs, join(root, 'index.jsonl'), INDEX_LIMIT) }
  catch { return records }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (value && typeof value === 'object' && typeof value.sessionId === 'string' && value.sessionId)
        records.set(value.sessionId, value)
    }
    catch {}
  }
  return records
}

/** Parses one `SessionA2uxEvent` agent event into `{ meta, entry, step }`. */
function parseAgentEvent(ae, line, timestamp, meta) {
  const stepId = typeof ae.stepId === 'string' && ae.stepId ? ae.stepId : null
  if (ae.kind === 'AgentTaskNameUpdatedEvent') {
    if (typeof ae.name === 'string' && ae.name.trim()) Object.assign(meta, { title: ae.name.trim(), titleRank: TITLE_RANK.agent })
    return { meta }
  }
  if (ae.kind === 'CurrentDirectoryUpdatedEvent') {
    if (typeof ae.currentDirectory === 'string' && ae.currentDirectory.trim()) meta.cwd = ae.currentDirectory.trim()
    return { meta }
  }
  if (ae.kind === 'AgentThoughtBlockUpdatedEvent') return { meta, step: 'open' }
  if (ae.kind === 'AskAsyncRequestUpdatedEvent') return { meta, step: 'reply' }
  if (ae.kind === 'ResultBlockUpdatedEvent') {
    const key = stepId ? `result:${stepId}` : lineKey(line)
    const entry = entryOf(key, 'assistant', undefined, timestamp, [typeof ae.result === 'string' ? ae.result : ''])
    return { meta, ...(entry ? { entry } : {}), step: 'reply' }
  }
  if (ae.kind === 'MarkdownBlockUpdatedEvent') {
    if (ae.agent?.kind && ae.agent.kind !== 'MainAgent') return { meta }
    const key = stepId ? `md:${stepId}` : lineKey(line)
    const entry = entryOf(key, 'assistant', undefined, timestamp, [typeof ae.text === 'string' ? ae.text : ''])
    return { meta, ...(entry ? { entry } : {}) }
  }
  if (ae.kind === 'TerminalBlockUpdatedEvent') {
    if (ae.status === 'IN_PROGRESS') {
      const entry = entryOf(stepId ? `${stepId}:call` : lineKey(line), 'assistant', 'call', timestamp, [callText('terminal', ae.command ?? '')])
      return { meta, ...(entry ? { entry } : {}), step: 'call' }
    }
    if (TOOL_DONE.has(ae.status)) {
      const output = typeof ae.presentableOutput === 'string' ? ae.presentableOutput
        : typeof ae.output === 'string' ? ae.output : typeof ae.details === 'string' ? ae.details : ''
      const entry = entryOf(stepId ? `${stepId}:result` : lineKey(line), 'tool', 'result', timestamp, [ae.command ? `$ ${ae.command}` : '', output])
      return { meta, ...(entry ? { entry } : {}), step: 'result' }
    }
    return { meta }
  }
  if (ae.kind === 'McpBlockUpdatedEvent') {
    if (ae.status === 'IN_PROGRESS') {
      const entry = entryOf(stepId ? `${stepId}:call` : lineKey(line), 'assistant', 'call', timestamp, [callText(ae.toolName ?? 'mcp', ae.input ?? '')])
      return { meta, ...(entry ? { entry } : {}), step: 'call' }
    }
    if (TOOL_DONE.has(ae.status)) {
      const output = typeof ae.details === 'string' ? ae.details : typeof ae.output === 'string' ? ae.output : ''
      const entry = entryOf(stepId ? `${stepId}:result` : lineKey(line), 'tool', 'result', timestamp, [ae.toolName ?? '', output])
      return { meta, ...(entry ? { entry } : {}), step: 'result' }
    }
    return { meta }
  }
  if (ae.kind === 'ToolBlockUpdatedEvent') {
    if (ae.status === 'IN_PROGRESS') {
      const entry = entryOf(stepId ? `${stepId}:call` : lineKey(line), 'assistant', 'call', timestamp, [callText(ae.toolType ?? 'tool', ae.text ?? '')])
      return { meta, ...(entry ? { entry } : {}), step: 'call' }
    }
    if (TOOL_DONE.has(ae.status)) {
      const entry = entryOf(stepId ? `${stepId}:result` : lineKey(line), 'tool', 'result', timestamp, [ae.text ?? '', ae.details ?? ''])
      return { meta, ...(entry ? { entry } : {}), step: 'result' }
    }
    return { meta }
  }
  if (ae.kind === 'ViewFilesBlockUpdatedEvent') {
    const files = Array.isArray(ae.files) ? ae.files.map(file => file?.relativePath ?? file?.path).filter(Boolean).join(', ') : ''
    if (ae.status === 'IN_PROGRESS') {
      const entry = entryOf(stepId ? `${stepId}:call` : lineKey(line), 'assistant', 'call', timestamp, [callText('view_files', files)])
      return { meta, ...(entry ? { entry } : {}), step: 'call' }
    }
    if (TOOL_DONE.has(ae.status)) {
      const entry = entryOf(stepId ? `${stepId}:result` : lineKey(line), 'tool', 'result', timestamp, [files, ae.details ?? ''])
      return { meta, ...(entry ? { entry } : {}), step: 'result' }
    }
    return { meta }
  }
  if (ae.kind === 'FileChangesBlockUpdatedEvent') {
    const paths = Array.isArray(ae.changes) ? ae.changes.map(change => change?.relativePath ?? change?.path ?? change?.filePath).filter(Boolean).join(', ') : ''
    if (ae.status === 'IN_PROGRESS') {
      const entry = entryOf(stepId ? `${stepId}:call` : lineKey(line), 'assistant', 'call', timestamp, [callText('file_changes', paths || 'edit')])
      return { meta, ...(entry ? { entry } : {}), step: 'call' }
    }
    if (TOOL_DONE.has(ae.status)) {
      const entry = entryOf(stepId ? `${stepId}:result` : lineKey(line), 'tool', 'result', timestamp, [paths || 'file_changes', ae.details ?? ''])
      return { meta, ...(entry ? { entry } : {}), step: 'result' }
    }
    return { meta }
  }
  if (ae.kind === 'CustomAgentBlockUpdatedEvent') {
    if (ae.status === 'STARTED' || ae.status === 'IN_PROGRESS') {
      const entry = entryOf(stepId ? `${stepId}:call` : lineKey(line), 'assistant', 'call', timestamp, [callText('subagent', ae.name ?? '')])
      return { meta, ...(entry ? { entry } : {}), step: 'call' }
    }
    if (TOOL_DONE.has(ae.status)) {
      const entry = entryOf(stepId ? `${stepId}:result` : lineKey(line), 'tool', 'result', timestamp, [ae.name ?? '', ae.details ?? ''])
      return { meta, ...(entry ? { entry } : {}), step: 'result' }
    }
    return { meta }
  }
  return { meta }
}

/**
 * The sessions of Junie: `<root>/<sessionId>/events.jsonl`, with `~/.junie/sessions` or `$JUNIE_HOME/sessions` as the
 * root. Junie stores the project directory (`projectDir`) in sibling `summary.json` and in `<root>/index.jsonl`, not in
 * `events.jsonl`, so `meta()` reads those files alongside the event stream.
 */
export class JunieSessionSource {
  constructor({ home, environment = {} }) {
    this.agent = 'junie'
    this.root = join(environment.JUNIE_HOME || join(home, '.junie'), 'sessions')
  }

  /** Each `events.jsonl` session file directly under a session directory of `<root>`. */
  async all(fs) {
    const entries = await fs.readdir(this.root, { withFileTypes: true }).catch(() => [])
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
      .map(name => ({ path: join(this.root, name, 'events.jsonl') }))
  }

  matches(path) {
    const parts = path.split(sep)
    return parts.length === 2 && parts[1] === 'events.jsonl'
  }

  /** Maps a watched path under `<root>`, including sibling metadata files, to its session `events.jsonl` path. */
  sessionFile(path) {
    const parts = path.split(sep)
    if (parts.length !== 2) return undefined
    if (parts[1] === 'events.jsonl' || parts[1] === 'session_metadata.json' || parts[1] === 'summary.json') return `${parts[0]}${sep}events.jsonl`
    return undefined
  }

  nameId(path) { return basename(dirname(path)) }

  pathOf(_cwd, sessionId) {
    return /^[^/\\]+$/.test(String(sessionId)) ? join(this.root, String(sessionId), 'events.jsonl') : undefined
  }

  /** The path of a Junie session does not encode its project directory, so each session file is a candidate. */
  async files(_directories, fs) { return this.all(fs) }

  relevant(path) { return this.matches(path) }

  /** A hash of the sibling `summary.json` and `session_metadata.json` files, or null when neither exists. */
  async metaStamp(path, fs) {
    const directory = dirname(path)
    const [summary, metadata] = await Promise.all([
      readSmall(fs, join(directory, 'summary.json'), SUMMARY_LIMIT).catch(() => null),
      readSmall(fs, join(directory, 'session_metadata.json'), METADATA_LIMIT).catch(() => null),
    ])
    if (summary === null && metadata === null) return null
    return createHash('sha256')
      .update(summary === null ? '0' : '1').update('\0').update(summary ?? '').update('\0')
      .update(metadata === null ? '0' : '1').update('\0').update(metadata ?? '')
      .digest('base64url').slice(0, 22)
  }

  /**
   * Reads session metadata from sibling `summary.json`, sibling `session_metadata.json` and fallback `<root>/index.jsonl`.
   */
  async meta(path, fs, indexMap) {
    const directory = dirname(path)
    const sessionId = basename(directory)
    const [summary, metadata] = await Promise.all([
      readJson(fs, join(directory, 'summary.json'), SUMMARY_LIMIT),
      readJson(fs, join(directory, 'session_metadata.json'), METADATA_LIMIT),
    ])
    let indexed
    if (!summary?.projectDir) indexed = (indexMap ?? await readJunieIndex(fs, this.root)).get(sessionId)
    const cwd = typeof summary?.projectDir === 'string' && summary.projectDir.trim() ? summary.projectDir.trim()
      : typeof indexed?.projectDir === 'string' && indexed.projectDir.trim() ? indexed.projectDir.trim() : undefined
    const startedAt = timeOf(summary?.createdAt ?? indexed?.createdAt)
    const updatedAt = timeOf(summary?.updatedAt ?? indexed?.updatedAt)
    const explicitTitle = typeof metadata?.explicitTitle === 'string' && metadata.explicitTitle.trim() ? metadata.explicitTitle.trim() : undefined
    const taskName = typeof summary?.taskName === 'string' && summary.taskName.trim() ? summary.taskName.trim()
      : typeof indexed?.taskName === 'string' && indexed.taskName.trim() ? indexed.taskName.trim() : undefined
    const title = explicitTitle ?? taskName
    const titleRank = explicitTitle ? TITLE_RANK.user : taskName ? TITLE_RANK.agent : undefined
    const archived = metadata?.archived === true
    return {
      sessionId,
      ...(cwd ? { cwd } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(title !== undefined ? { title, titleRank } : {}),
      ...(archived ? { archived: true } : {}),
    }
  }

  parse(value, line, path) {
    const meta = { sessionId: this.nameId(path) }
    const timestamp = value.timestampMs ?? value.timestamp
    if (value.kind === 'UserPromptEvent') {
      const text = typeof value.presentablePrompt === 'string' && value.presentablePrompt.trim() ? value.presentablePrompt
        : typeof value.prompt === 'string' ? value.prompt : ''
      const key = typeof value.requestId === 'string' && value.requestId ? value.requestId : lineKey(line)
      const entry = entryOf(key, 'user', undefined, timestamp, [text])
      return { meta, ...(entry ? { entry } : {}), step: 'prompt' }
    }
    if (value.kind === 'TaskStartedEvent') return { meta, step: 'open' }
    if (value.kind === 'TaskState') return TURN_END.has(value.state) ? { meta, step: 'end' } : { meta }
    if (value.kind === 'CancelAgentEvent') return { meta, step: 'end' }
    if (value.kind === 'SessionA2uxEvent' && value.event?.agentEvent && typeof value.event.agentEvent === 'object') {
      const parsed = parseAgentEvent(value.event.agentEvent, line, timestamp, meta)
      if (!parsed.step && value.event.state === 'INPUT_REQUIRED') parsed.step = 'reply'
      return parsed
    }
    return { meta }
  }
}
