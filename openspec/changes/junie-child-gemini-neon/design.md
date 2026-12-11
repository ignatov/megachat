# Design

## Context

The main agent runs on pi-ai. `CentralConfigurationService.models()` gives the registry: the provider `anthropic` with
the key of the route `anthropic` of `central run pi`. The output of `central run pi` also has the routes `openai` and
`google-vertex`. The children run as ACP agents through `AcpRunService`, which knows the agents `claude` and `codex`.

## Decisions

### Gemini 4 Neon through the route `google-vertex`

`models()` adds a provider `google-vertex` with the API `google-vertex` of pi-ai and one model, `gemini-4-neon`
(`GEMINI_MODELS` of `src/CentralConfigurationService.mjs`). The definition of the model comes from the registry of pi-ai
1.8.0 (`GOOGLE_VERTEX_MODELS`), so Megachat holds no copy of it. Its auth reads the route `google-vertex` of `central run pi`
and gives its base URL and key. The base URL ends in `/v1beta1/projects/wire-project/locations/wire-location`, so the
Vertex adapter sends no API version of its own. The adapter refuses a fetch of its own, so the requests of Gemini get
no log line of `logFailedRequests`. The provider has only Neon, because only Neon is checked.

### The level xhigh of Gemini 4 Neon

pi-ai 1.5.1 had no Gemini 4 Neon, and its Vertex adapter sent only the Google levels `MINIMAL` to `HIGH`. The first
version of the change thus took the levels of Gemini 4 Argon: `low`, `medium` and `high`. pi-ai 1.8.0 has Gemini 4 Neon
with `xhigh: 'xhigh'` and `max: null`, and its adapter sends `thinkingLevel: XHIGH` through `@google/genai` 3.6.1. The
route of Central accepted `XHIGH` for `gemini-4-neon` on 2026-12-09, and Junie offers `xhigh` for Neon too. So Megachat
moves to pi-ai 1.8.0. `@earendil-works/chord`, `pi-durable` and `pi-schema` move to 1.8.0 too, because `pi-durable`
pins the exact version of `pi-ai`, and two versions of `pi-ai` in one build would give two model registries.

The family has breaking changes between 1.5.1 and 1.8.0. Megachat uses three of them: `Conversation.admit(tx, draft)`
replaces `submit(tx, draft)` (1.6.1), the result of the hook `beforeCompact` is `{ kind: 'summary', summary }` (1.6.1),
and a `FileSystem` has `flushDir` (1.8.0), which `ProjectReadEnv` refuses as each other write. The storage of 1.8.0
migrates `conversation.sqlite` from the schema version 2 to 3 at its first open, and the migration cannot be undone. An
earlier build then refuses the state with `newerState`, so the requirement "State with a note in v0.3.0" of
`session-notes` goes away. A user who wants a way back keeps a copy of the state before the first start.

### Junie through Central

`childLaunch('junie')` gives `central run junie -- --acp=true` with the directory `bin` of Megachat first on the
`PATH`, the variable `MEGACHAT_JUNIE_PATH`, and the environment of a Codex child: no variable of Claude Code and no
`MEGACHAT_*` variable. Central starts `junie` of the `PATH` with `--mcp-location=...` and the route in
`JUNIE_PROXY_CONFIG`. The shim `bin/junie` starts `MEGACHAT_JUNIE_PATH` with the same arguments. `findJunie` gives that
path: `MEGACHAT_JUNIE`, else the first `junie` of the `PATH` outside `bin`, else the newest
`acp-agents/junie/<version>/junie` of the cache directories of JetBrains (`~/Library/Caches/JetBrains/*` on macOS,
`$XDG_CACHE_HOME/JetBrains/*` or `~/.cache/JetBrains/*` on Linux, `%LOCALAPPDATA%/JetBrains/*` on Windows). Without a
Junie, the launch fails with `junieMissing`.

### The model of a Junie child

The answer to `session/new` and to `session/load` of Junie holds `configOptions`. The option `model` groups its values,
such as `mix.normal` and `v1:13:proxy:central:gemini-4-neon`. The number after `v1:` is not the same in Air (15) and in
a session of Megachat (13), so the setting holds only the model ID. `junieModelValue` gives the value that is the ID or
that ends with `:<ID>`. Megachat sends it in `session/set_config_option` with the `configId` `model`. Without such a
value, the run fails with `childJunieModel` before the prompt, with no continuation.

### The effort of a Junie child

A Junie session has the option `effort` with the values `none`, `low`, `medium`, `high`, `xhigh` and `max`. Each value
of the option `model` gives the efforts of its model in `_meta.jetbrains.air.reasoningEfforts`: Gemini 4 Neon has
`low`, `medium`, `high` and `xhigh`, and the recommended effort `medium`. A change of the model resets the effort to the
recommended effort of the model. So the setting `children.junieEffort` goes in its own `session/set_config_option` with
the `configId` `effort` after the model request, in each start and each load. `junieEffortAllowed` checks the effort
against the efforts of the model in the answer to the model request, else in the answer to `session/new` or
`session/load`. Without a list of the model, the values of the option `effort` apply, and the answer of Junie decides.
An effort that the model does not allow, or that Junie refuses, fails the run with `childJunieEffort` before the prompt,
with no continuation. `inherit`, the default, sends no request, so a Junie child keeps the recommended effort of its
model, as before the setting. `none` is not a value, because the main agent has no use for a Junie child without
reasoning.

### The state

A run has the agent `junie`. `serviceSession` follows `children.showInProject` for a new Junie child (and stays `false`
for `agents_resume`), so `_session/service/record` and `asyncTaskSessions` (`rowSession`) send `{ agentId: "junie",
sessionId, cwd }` to Air, matching Air's `DefaultAgentSessionNamespaceResolver` (`namespaceId: "junie"`).
`settings.json` gets the key `children.junieModel`, global or for a project. An older file has no key, so the default
`gemini-4-neon` applies, and an older build ignores the key and keeps it.

### Junie sessions on disk

Junie stores each saved session under `~/.junie/sessions/<sessionId>/` (or `$JUNIE_HOME/sessions/<sessionId>/`) with
`events.jsonl` for the event stream, `summary.json` for `projectDir`, `taskName` and timestamps, optional
`session_metadata.json` for `explicitTitle` and `archived`, and a root `index.jsonl` as fallback metadata for older
sessions without `summary.json`. `events.jsonl` does not carry `projectDir`, so `JunieSessionSource` exposes `meta(path, fs)`
to read those sibling files for both `SessionIndexService` and `SessionCatalog`. Junie re-emits completed tool and
result blocks with the same `stepId`, so entries are keyed by `requestId` and `stepId` to deduplicate them cleanly in
both live reads (`JunieSessionHistoryService`) and `sessions.sqlite`. `agents_resume` validates the session through
`SessionHistoryService.read`, admits a `junie` run with `serviceSession: false`, and lets `AcpRunService` call
`session/load` and apply `children.junieModel` and `children.junieEffort`.

### Junie running sessions and archiving

`AgentProcesses` recognizes the `junie` binary (`junie.app/Contents/MacOS/junie` and `/junie/` scripts) across terminal,
IDE, Megachat child and orphan parent chains, while `bin/junie` stays passive as a Megachat script. `JunieSessionSource`
provides `pathOf` for immediate log lookup and maps `AskAsyncRequestUpdatedEvent` (`INPUT_REQUIRED`) to a finished-turn
step (`waiting_for_user`). `SessionArchive` supports `agent=junie` by atomically updating `archived` in sibling
`session_metadata.json` while preserving `explicitTitle` and `forkedFrom`, generating `junie junie://sessions/<id>` as
the resume command, and checking Air threads read-only via `AirStore` (`namespaceId: "junie"`).

### Through a disconnect and a restart

Nothing changes. A Junie run is an ACP run of the daemon, as a Codex run is: the state keeps the run, and a restart
gives it a continuation that loads its session.

## ACP messages

A Junie child gets `initialize`, `session/new` or `session/load`, `session/set_config_option` (`configId` `model`),
`session/prompt`, `session/cancel` and `_session/steering`. Megachat reads `_meta.steering.supported` of `initialize`
and `configOptions` of the session answer. No new `_meta` key.

## Risks

- A new build of Junie can change the form of the values of its model option. The run then fails before its prompt,
  with the message of the setting.
- The prices of Neon are an assumption, so `budget.dailyUsd` can count wrong for Neon.
