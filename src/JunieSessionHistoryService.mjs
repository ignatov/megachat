import * as fileSystem from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { JunieSessionSource, readJunieIndex } from './JunieSessionSource.mjs'
import { requireCondition } from './messages.mjs'
import { isInside, parseLine, readLines, timeOf } from './SessionLog.mjs'

const LIST_LIMIT = 10
const READ_LIMIT = 20

const iso = time => Number.isFinite(time) ? new Date(time).toISOString() : null

async function resolvePath(fs, target) {
  try { return await fs.realpath(target) }
  catch { return target }
}

/**
 * Reads Junie sessions directly from `~/.junie/sessions` (or `$JUNIE_HOME/sessions`) when the local session index is
 * off or does not hold a session yet. Reads are read-only and never launch a Junie process.
 */
export class JunieSessionHistoryService {
  constructor({ home = homedir(), environment = process.env, fs = fileSystem } = {}) {
    this.source = new JunieSessionSource({ home, environment })
    this.fs = fs
  }

  async list(cwd, cursor) {
    const offset = cursor === null ? 0 : Number(cursor)
    requireCondition(Number.isSafeInteger(offset) && offset >= 0)
    const target = await resolvePath(this.fs, cwd)
    const indexed = await readJunieIndex(this.fs, this.source.root)
    const dirEntries = await this.fs.readdir(this.source.root, { withFileTypes: true }).catch(() => [])
    const ids = new Set([...indexed.keys(), ...dirEntries.filter(entry => entry.isDirectory()).map(entry => entry.name)])
    const found = []
    for (const sessionId of ids) {
      const eventsPath = join(this.source.root, sessionId, 'events.jsonl')
      const meta = await this.source.meta(eventsPath, this.fs, indexed)
      if (!meta.cwd) continue
      const resolved = await resolvePath(this.fs, meta.cwd)
      if (!isInside(target, resolved)) continue
      const stat = await this.fs.stat(eventsPath).catch(() => undefined)
      const updatedMs = meta.updatedAt ?? (stat?.isFile() ? stat.mtimeMs : undefined) ?? meta.startedAt ?? 0
      found.push({
        updatedMs,
        info: {
          sessionId,
          ...(meta.title !== undefined ? { title: meta.title } : {}),
          cwd: meta.cwd,
          updatedAt: iso(updatedMs),
          ...(meta.startedAt !== undefined ? { startedAt: iso(meta.startedAt) } : {}),
          ...(meta.archived ? { archived: true } : {}),
        },
      })
    }
    found.sort((left, right) => right.updatedMs - left.updatedMs || right.info.sessionId.localeCompare(left.info.sessionId))
    const page = found.slice(offset, offset + LIST_LIMIT).map(item => item.info)
    return { sessions: page, nextCursor: offset + LIST_LIMIT < found.length ? String(offset + LIST_LIMIT) : null }
  }

  async read(cwd, sessionId, cursor) {
    const offset = cursor === null ? 0 : Number(cursor)
    requireCondition(Number.isSafeInteger(offset) && offset >= 0)
    const target = await resolvePath(this.fs, cwd)
    const directory = join(this.source.root, sessionId)
    const eventsPath = join(directory, 'events.jsonl')
    const meta = await this.source.meta(eventsPath, this.fs)
    requireCondition(meta.cwd, 'missing')
    const resolved = await resolvePath(this.fs, meta.cwd)
    requireCondition(isInside(target, resolved), 'missing')
    const dirStat = await this.fs.stat(directory).catch(() => undefined)
    requireCondition(dirStat?.isDirectory(), 'missing')

    const entries = []
    const byKey = new Map()
    let title = meta.title
    let titleRank = meta.titleRank
    let lastTimestamp = meta.updatedAt
    const eventsStat = await this.fs.stat(eventsPath).catch(() => undefined)
    if (eventsStat?.isFile()) {
      for await (const batch of readLines(this.fs, eventsPath)) {
        for (const line of batch.lines) {
          const item = parseLine(this.source, line, eventsPath)
          if (!item) continue
          const found = item.parsed.meta ?? {}
          if (found.title !== undefined && !(titleRank > found.titleRank)) {
            title = found.title
            titleRank = found.titleRank
          }
          const entry = item.parsed.entry
          if (!entry) continue
          if (Number.isFinite(entry.timestamp)) lastTimestamp = Math.max(lastTimestamp ?? 0, entry.timestamp)
          const formatted = {
            id: entry.key,
            role: entry.role,
            ...(entry.tool ? { tool: entry.tool } : {}),
            ...(Number.isFinite(entry.timestamp) ? { timestamp: iso(entry.timestamp) } : {}),
            text: entry.text,
          }
          const existing = byKey.get(entry.key)
          if (existing !== undefined) {
            if (formatted.text.length >= entries[existing].text.length) entries[existing] = formatted
          }
          else {
            byKey.set(entry.key, entries.length)
            entries.push(formatted)
          }
        }
      }
    }
    const updatedMs = lastTimestamp ?? (eventsStat?.isFile() ? eventsStat.mtimeMs : undefined) ?? timeOf(meta.startedAt)
    const session = {
      sessionId,
      ...(title !== undefined ? { title } : {}),
      cwd: meta.cwd,
      updatedAt: iso(updatedMs),
      ...(meta.startedAt !== undefined ? { startedAt: iso(meta.startedAt) } : {}),
      ...(meta.archived ? { archived: true } : {}),
    }
    const page = entries.slice(offset, offset + READ_LIMIT)
    return { session, entries: page, nextCursor: offset + READ_LIMIT < entries.length ? String(offset + READ_LIMIT) : null }
  }

  close() {}
}
