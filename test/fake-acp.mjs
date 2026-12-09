import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { agent, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk/unstable'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

let cancel
let cancelled = false
let servers = []
// The prompt `steer` waits for a steering request or a cancel. FAKE_ACP_STEERING gives the answers to the steering
// requests in their order, separated by commas, and the last answer repeats: injected (the default), promptRequired,
// failed, error, drop (injected, and the turn ends with no work after it), trail (injected, with a chunk of the reply
// before the answer and one more chunk of the same reply after it, then the end of the turn), or hang (no answer). off is an agent
// without the steering extension.
const answers = (process.env.FAKE_ACP_STEERING ?? 'injected').split(',')
let steerings = 0
let prompting = false
let steered
let prompted = false
/** Writes [text] to the error output, and resolves when the pipe took it, so an exit after it loses no text. */
const writeError = text => new Promise(resolve => process.stderr.write(text, resolve))
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
// The shapes of the adapters of ACP (see openspec/changes/archive/2026-11-12-keep-child-error-output/design.md). FAKE_ACP_STDERR
// is a JSON array of chunks that the agent writes to its error output at its start, with a pause between the chunks, so
// each chunk comes alone. FAKE_ACP_NEW sets the answer to session/new: internal (a plain Error with the message
// FAKE_ACP_DETAILS, which the SDK of ACP gives as -32603 "Internal error" with the data { details }), auth (the ACP error
// authRequired), exit (an exit with the code FAKE_ACP_EXIT, 3 by default, and no answer), late (internal, then the line
// "Error: late reason" on the error output and an exit), or app-server (the code 1001 of codex-acp with a message of two
// lines).
const startFailure = process.env.FAKE_ACP_NEW
// FAKE_ACP_MODEL_OPTIONS lists the values of the option `model` of a session, as Junie gives them in its answer to
// session/new and session/load: the first value in a group of its own, the other values in a second group.
// FAKE_ACP_EFFORTS is a JSON object that gives the efforts of each model value, as Junie gives them in
// `_meta.jetbrains.air.reasoningEfforts`, and its first effort is the recommended effort. With it, the session has the
// option `effort`, a change of the model resets the effort to the recommended effort, and an effort that the current
// model does not allow is refused, as Junie does.
const efforts = process.env.FAKE_ACP_EFFORTS ? JSON.parse(process.env.FAKE_ACP_EFFORTS) : undefined
const optionState = {}
const configOptions = () => {
  const values = process.env.FAKE_ACP_MODEL_OPTIONS?.split(',')
  if (!values) return {}
  optionState.model ??= values[0]
  optionState.effort ??= efforts?.[optionState.model]?.[0] ?? 'low'
  const entry = value => ({ value, name: value,
    ...(efforts?.[value] ? { _meta: { jetbrains: { air: { version: 1, reasoningEfforts: { values: efforts[value], recommended: efforts[value][0] } } } } } : {}) })
  const group = (name, items) => ({ group: name, name, options: items.map(entry) })
  return { configOptions: [{ type: 'select', id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
    { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: optionState.model,
      options: [group('default', values.slice(0, 1)), group('central', values.slice(1))] },
    ...(efforts ? [{ type: 'select', id: 'effort', name: 'Effort', category: 'thought_level', currentValue: optionState.effort,
      options: ['none', 'low', 'medium', 'high', 'xhigh', 'max'].map(value => ({ value, name: value })) }] : [])] }
}
agent({ name: 'fake-claude' })
  .onRequest(methods.agent.initialize, async () => {
    for (const chunk of JSON.parse(process.env.FAKE_ACP_STDERR ?? '[]')) {
      await writeError(chunk)
      await pause(20)
    }
    return { protocolVersion: 1,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: process.env.FAKE_ACP_HTTP !== '0' } }, authMethods: [],
      ...(answers[0] === 'off' ? {} : { _meta: { steering: { supported: true } } }) }
  })
  .onRequest('_session/steering', params => params, async ctx => {
    if (answers[0] === 'off') throw RequestError.methodNotFound('_session/steering')
    const answer = answers[Math.min(steerings++, answers.length - 1)]
    await appendFile(join(process.cwd(), 'steerings'), `${JSON.stringify(ctx.params)}\n`)
    if (answer === 'hang') return new Promise(() => {})
    if (answer === 'error') throw RequestError.internalError()
    if (answer === 'failed') return { outcome: 'failed' }
    const text = ctx.params.prompt.map(block => block.text).join('\n')
    // The turn ended before the request arrived.
    if (answer === 'promptRequired') { steered?.({ text, work: false }); return { outcome: 'promptRequired', reason: 'noRunningTurn' } }
    if (!prompting) return { outcome: 'promptRequired', reason: 'noRunningTurn' }
    // The reply of the step streams at the time of the request. The Codex adapter can send the rest after its answer.
    if (answer === 'trail') await ctx.client.notify(methods.client.session.update, {
      sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The reply ' } },
    })
    if (steered) setImmediate(steered, { text, work: answer !== 'drop' && answer !== 'trail', trail: answer === 'trail' })
    return { outcome: 'injected' }
  })
  .onRequest(methods.agent.session.new, async ctx => {
    // An agent without a login refuses each new session, as Codex ACP and Claude ACP do.
    if (process.env.FAKE_ACP_LOGIN === 'missing' || startFailure === 'auth') throw RequestError.authRequired()
    if (startFailure === 'exit') {
      await writeError('')
      process.exit(Number(process.env.FAKE_ACP_EXIT ?? 3))
    }
    if (startFailure === 'late') setTimeout(async () => { await writeError('Error: late reason\n'); process.exit(1) }, 50)
    if (startFailure === 'internal' || startFailure === 'late') throw new Error(process.env.FAKE_ACP_DETAILS ?? 'Claude Code process exited with code 1')
    if (startFailure === 'app-server') {
      throw new RequestError(1001, 'The Codex app-server exited with code 1. Restart the agent.\nError: unauthorized: the key is not valid')
    }
    servers = ctx.params.mcpServers
    await writeFile(join(process.cwd(), 'session-request.json'), JSON.stringify({
      operation: 'new', claudeOptions: !!ctx.params._meta?.claudeCode,
    }))
    // The options of a Claude session, so a test can read the settings sources and the session settings.
    if (ctx.params._meta?.claudeCode) await writeFile(join(process.cwd(), 'claude-options.json'), JSON.stringify(ctx.params._meta.claudeCode.options))
    await writeFile(join(process.cwd(), 'agent.pid'), String(process.pid))
    return { sessionId: 'fake-session', ...configOptions() }
  })
  .onRequest(methods.agent.session.load, async ctx => {
    servers = ctx.params.mcpServers
    await writeFile(join(process.cwd(), 'session-request.json'), JSON.stringify({
      operation: 'load', sessionId: ctx.params.sessionId, claudeOptions: !!ctx.params._meta?.claudeCode,
    }))
    await ctx.client.notify(methods.client.session.update, {
      sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old replay' } },
    })
    return configOptions()
  })
  // Each mode request, so a test can read the mode that the daemon sends. FAKE_ACP_MODES lists the modes of the
  // session, as the adapter lists the modes that the settings of Claude Code allow. The value exit ends the agent.
  .onRequest(methods.agent.session.setMode, async ctx => {
    await appendFile(join(process.cwd(), 'modes'), `${ctx.params.modeId} ${prompted ? 'after' : 'before'} the prompt\n`)
    // An agent that ends in the request, as after a crash.
    if (process.env.FAKE_ACP_MODES === 'exit') process.exit(1)
    if (!(process.env.FAKE_ACP_MODES ?? 'default,acceptEdits,plan,auto').split(',').includes(ctx.params.modeId))
      throw RequestError.invalidParams(undefined, `Mode ${ctx.params.modeId} is not available in this session`)
    return {}
  })
  // Each configuration request, so a test can read the model that the daemon sends. FAKE_ACP_MODELS lists the models
  // of the session, as the adapter lists the models that the settings of Claude Code allow.
  .onRequest(methods.agent.session.setConfigOption, async ctx => {
    await appendFile(join(process.cwd(), 'configs'), `${ctx.params.configId}=${ctx.params.value} ${prompted ? 'after' : 'before'} the prompt\n`)
    if (ctx.params.configId === 'model' && process.env.FAKE_ACP_MODELS && !process.env.FAKE_ACP_MODELS.split(',').includes(ctx.params.value))
      throw RequestError.invalidParams(undefined, `Invalid value for config option model: ${ctx.params.value}`)
    if (!efforts) return { configOptions: [] }
    if (ctx.params.configId === 'model') {
      optionState.model = ctx.params.value
      optionState.effort = efforts[ctx.params.value]?.[0] ?? 'low'
    }
    if (ctx.params.configId === 'effort') {
      if (!(efforts[optionState.model] ?? []).includes(ctx.params.value))
        throw RequestError.invalidParams(undefined, `Invalid value for config option effort: ${ctx.params.value}`)
      optionState.effort = ctx.params.value
    }
    return configOptions()
  })
  .onNotification(methods.agent.session.cancel, () => { cancelled = true; cancel?.() })
  .onRequest(methods.agent.session.prompt, async ctx => {
    prompting = true
    prompted = true
    try { return await answerPrompt(ctx) }
    finally { prompting = false }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))

async function answerPrompt(ctx) {
  const text = ctx.params.prompt.at(-1).text
  // The prompt `steer` takes a steering request from its arrival. A test sends the request when it reads `dispatches`,
  // so a request can arrive before the writes below end, and the turn must then keep the message.
  const steering = text === 'steer' && !cancelled ? new Promise(resolve => { steered = resolve; cancel = () => resolve(null) }) : undefined
  await appendFile(join(process.cwd(), 'dispatches'), `${text}\n`)
  // Each prompt with all of its blocks, so a test can read the blocks that the daemon adds before the task.
  await appendFile(join(process.cwd(), 'prompts'), `${JSON.stringify(ctx.params.prompt.map(block => block.text))}\n`)
  if (text === 'crash') process.exit(1)
  // The prompt `fatal` writes the reason of a crash to the error output, then ends the agent during the prompt.
  if (text === 'fatal') {
    await writeError('Error: The adapter crashed.\n')
    process.exit(1)
  }
  // The prompt `killed` writes the debug lines of the adapter of Claude Code for a new session. Then it sends the signal
  // SIGKILL to the agent process of the run, which is the supervisor above this process, as the live smoke run does. The
  // pause lets the supervisor give the lines to the daemon first. Then this process ends too.
  if (text === 'killed') {
    await writeError('[session/create] sessionId=fake-session phase=settings durationMs=4 totalMs=12\n')
    await writeError('[session/create] sessionId=fake-session phase=register durationMs=1 totalMs=2683\n')
    await pause(500)
    process.kill(process.ppid, 'SIGKILL')
    process.exit(1)
  }
  // The prompt `fail` throws a plain Error, which the SDK of ACP gives as -32603 with the data { details }.
  if (text === 'fail') throw new Error('The turn failed.')
  // The prompt `chatty` writes to the error output, as an adapter writes its debug lines, and completes.
  if (text === 'chatty') await writeError('debug: the session starts\n')
  // The prompt `noisy` writes more error output than a child may write, then waits as `wait` does.
  if (text === 'noisy') process.stderr.write('x'.repeat(10 * 1024 * 1024 + 1))
  if (text === 'wait' || text === 'noisy') {
    if (!cancelled) await new Promise(resolve => { cancel = resolve })
    return { stopReason: 'cancelled' }
  }
  if (text === 'steer') {
    const message = steering ? await steering : null
    steered = undefined
    if (!message) return { stopReason: cancelled ? 'cancelled' : 'end_turn' }
    if (message.trail) await ctx.client.notify(methods.client.session.update, {
      sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ends here.\n' } },
    })
    if (!message.work) return { stopReason: 'end_turn' }
    await ctx.client.notify(methods.client.session.update, {
      sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `steered: ${message.text}\n` } },
    })
    return { stopReason: 'end_turn' }
  }
  // Two tool calls, the second one fails, and a reply in three parts with a secret across two of them.
  if (text === 'tools') {
    const update = update => ctx.client.notify(methods.client.session.update, { sessionId: 'fake-session', update })
    await update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read', kind: 'read', status: 'pending', _meta: { claudeCode: { toolName: 'Read' } } })
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', title: 'Read README.md', status: 'completed' })
    await update({ sessionUpdate: 'tool_call', toolCallId: 'run-1', title: 'npm test', kind: 'execute', status: 'pending' })
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 'run-1', status: 'failed' })
    for (const text of ['The README ', 'says hello.\n\nThe key is sk-', 'abcdefghijklmnopqrstuvwxyz in the file.\n']) {
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    }
    return { stopReason: 'end_turn' }
  }
  if (text === 'approval') {
    const answer = await ctx.client.request(methods.client.session.requestPermission, {
      sessionId: 'fake-session', toolCall: { toolCallId: 'write', title: 'Write a file' },
      options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }],
    })
    if (answer.outcome.outcome !== 'selected') return { stopReason: 'cancelled' }
  }
  // The approval of a plan with the options of the adapter of Claude Code when it allows the mode bypassPermissions.
  if (text === 'plan') {
    const answer = await ctx.client.request(methods.client.session.requestPermission, {
      sessionId: 'fake-session', toolCall: { toolCallId: 'plan', title: 'Approve Plan', kind: 'switch_mode' },
      options: [{ optionId: 'exit-plan-clear-bypass', kind: 'allow_always', name: 'Yes, clear context and bypass permissions' },
        { optionId: 'exit-plan-auto', kind: 'allow_always', name: 'Yes, and use auto mode' },
        { optionId: 'exit-plan-bypass', kind: 'allow_always', name: 'Yes, and bypass permissions' },
        { optionId: 'exit-plan-default', kind: 'allow_once', name: 'Yes, manually approve edits' },
        { optionId: 'reject', kind: 'reject_once', name: 'No, keep planning' }],
    })
    await writeFile(join(process.cwd(), 'plan-answer'), JSON.stringify(answer.outcome))
  }
  if (text === 'approvals') {
    const answers = await Promise.all(['first', 'second'].map(name => ctx.client.request(methods.client.session.requestPermission, {
      sessionId: 'fake-session', toolCall: { toolCallId: name, title: `Write the ${name} file` },
      options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }],
    })))
    if (answers.some(answer => answer.outcome.outcome !== 'selected')) return { stopReason: 'cancelled' }
  }
  // A child that prints its environment: the key in two chunks, and a last word without a white space after it. Then it
  // asks for a permission for a command with the base URL in its title and in its input.
  if (text === 'environment') {
    const { ANTHROPIC_API_KEY: key = '', ANTHROPIC_BASE_URL: address = '' } = process.env
    for (const part of [`ANTHROPIC_API_KEY=${key.slice(0, 10)}`, `${key.slice(10)}\nANTHROPIC_BASE_URL=${address}\nThe end`]) {
      await ctx.client.notify(methods.client.session.update, {
        sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } },
      })
    }
    const answer = await ctx.client.request(methods.client.session.requestPermission, {
      sessionId: 'fake-session', toolCall: { toolCallId: 'curl', title: `curl ${address}/v1/models`, kind: 'execute',
        rawInput: { command: `curl ${address}/v1/models`, description: 'List the models' } },
      options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }],
    })
    return { stopReason: answer.outcome.outcome === 'selected' ? 'end_turn' : 'cancelled' }
  }
  let previous = await readFile(join(process.cwd(), 'dispatches'), 'utf8')
  if (text.startsWith('history:')) {
    const server = servers.find(server => server.name === 'megachat')
    const history = new Client({ name: 'fake-child', version: '1' })
    try {
      await history.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])) },
      }))
      const result = await history.callTool({ name: 'history', arguments: { query: text.slice('history:'.length) } })
      previous = result.content[0].text
    }
    finally { await history.close() }
  }
  await ctx.client.notify(methods.client.session.update, {
    sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: previous } },
  })
  return { stopReason: 'end_turn' }
}
