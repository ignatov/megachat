# Proposal

## Why

The user wants two more choices in Megachat. The main agent must be able to run on Gemini 4 Neon. A child task must be
able to go to Junie, the coding agent of JetBrains, and Junie must run on Gemini 4 Neon by default.

The model registry of pi-ai 1.5.1 has no Gemini 4 Neon, and pi-ai 1.8.0 has it with the level `xhigh`. But `central run pi` gives a route `google-vertex` next to
`anthropic` and `openai`, and that route accepts the model ID `gemini-4-neon`. Junie 26.11.4 has an ACP mode
(`--acp=true`), and `central run junie` starts Junie with the route of Central in `JUNIE_PROXY_CONFIG`. Through that
route, the model option of a Junie session lists `v1:13:proxy:central:gemini-4-neon`. Both runs are in
`docs/manual-checks.md`.

## What Changes

Where it shows: the chat (the tools `agents_settings`, `agents_spawn`, `agents_send`, `agents_list` and
`agents_accounts`), the choice of the main agent in the prompt box of Air, and the rows of the child tasks.

- **Gemini 4 Neon as the main model.** The model registry gets the provider `google-vertex` with one model,
  `google-vertex/gemini-4-neon`. Its key and base URL come from the route `google-vertex` of `central run pi`.
  `coordinator.model` accepts it, `children.piModel` accepts it too, and the choice of the main agent in Air offers it.
  The definition and the levels `low`, `medium`, `high` and `xhigh` come from pi-ai 1.8.0, so pi-ai and its family move
  from 1.5.1 to 1.8.0.
- **Junie as a child agent.** `children.agent` accepts `junie`. `agents_spawn` accepts `agent=junie`. A Junie child
  starts as `central run junie -- --acp=true`. The shim `bin/junie` comes first on the `PATH` and starts the Junie that
  Megachat found: `MEGACHAT_JUNIE`, else `junie` of the `PATH`, else the newest Junie of the ACP registry of a JetBrains
  IDE or of Air.
- **The new setting `children.junieModel`.** The default is `gemini-4-neon`. `inherit` leaves the model to the settings
  of Junie. Another value is a model ID of Junie, such as `claude-opus-5-5` or the preset `mix.hard`. Megachat finds the
  value of the option `model` of the session that holds the ID, and sends it before the prompt. A model that Junie
  does not list fails the run before the prompt.
- **The new setting `children.junieEffort`.** The default `inherit` sends no effort, so Junie gives the recommended
  effort of the model, `medium` for Gemini 4 Neon. `low`, `medium`, `high`, `xhigh` and `max` go to the option `effort`
  of the session after the model, also in a follow-up. An effort that the model does not allow fails the run before the
  prompt.
- **The account check** also checks Junie when Megachat finds a Junie or `children.agent` is `junie`.
- A follow-up and a continuation load the Junie session with `session/load`. A message of the user goes to a Junie
  child that works through `_session/steering`, because Junie announces `_meta.steering.supported`.
- **Junie session search, history and resume.** `JunieSessionSource` reads `~/.junie/sessions/<sessionId>/events.jsonl`
  (or `$JUNIE_HOME/sessions`) with metadata from `summary.json`, `session_metadata.json` and `index.jsonl` for the local
  session index and the live table of `agents_session_history` (`order: "newest"`). `JunieSessionHistoryService` reads
  Junie sessions live when `sessions.index` is off. `agents_sessions`, `agents_session_history` and the child MCP
  history tools include `junie`. `agents_resume` accepts `agent=junie`, preserves the existing session in the session
  list, and applies `children.junieModel` and `children.junieEffort`.
- **Junie running sessions, archiving and Air service sessions.** `agents_running`, `agents_stop` and `sessions.notes`
  include running Junie processes (CLI, IDE and Megachat children) and read status from `events.jsonl` (including
  `AskAsyncRequestUpdatedEvent` / `INPUT_REQUIRED`) and pending Megachat permissions. `agents_archive` supports
  `archive`, `restore`, `list` and `search` for `agent=junie` via sibling `session_metadata.json` (`archived: true`/`false`),
  resume command `junie junie://sessions/<sessionId>`, and read-only Air thread checks (`namespaceId: "junie"`).
  `children.showInProject` controls `_session/service/record` and `asyncTaskSessions` (`rowSession`) for Junie children.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `child-settings`: the value `junie` of `children.agent`, and the settings `children.junieModel` and
  `children.junieEffort`.
- `project-settings`: `children.junieModel` and `children.junieEffort` can have a project value.
- `settings`: a model of `children.junieModel` need not be in the registry, and the choice of the main agent offers
  Gemini 4 Neon.
- `conversation`: the model registry has Gemini 4 Neon through Central.
- `delegation`: a task can go to Junie, and `agents_resume` can continue an existing Junie session.
- `session-history`: `agents_sessions`, `agents_session_history` and the child MCP history tools include Junie.
- `session-index`: the local session index includes `~/.junie/sessions` (`$JUNIE_HOME/sessions`).
- `session-logs`: the live table of session files includes Junie for `agents_session_history` with `order: "newest"`.
- `running-sessions`: `agents_running`, `agents_stop` and `sessions.notes` include running Junie processes.
- `accounts`: the check of Junie.
- `launch`: the launch of a Junie child.
- `session-notes`: the requirement that a daemon of v0.3.0 opens a state of this build goes away. Pi Durable 1.8.0
  migrates the state to the schema version 3, and an earlier build refuses that state.

No ACP extension changes. A Junie child uses only the standard ACP requests and `_session/steering`, which Megachat
already sends to the Claude and Codex adapters. Air needs no change.

## Impact

- The first start of this build migrates `conversation.sqlite` to the schema version 3 of Pi Durable 1.8.0. The
  migration cannot be undone. Each earlier build, also v0.13.0, then refuses the state with "Megachat state was created
  by a newer Megachat build; update Megachat." A return to an earlier build needs a copy of the state from before.
- The code of Megachat follows the breaking changes of Pi Durable 1.6.1 to 1.8.0: `admit(tx, draft)` replaces
  `submit(tx, draft)`, the hook `beforeCompact` returns `{ kind: 'summary', summary }`, and the read-only file system of
  a pi child has `flushDir`.

## Out of scope

- `children.permissionMode` for Junie. Junie keeps its own option `brave_mode`.
- An effort setting of a Claude or Codex child. They take the effort of their own settings files.
- A pair with Junie in the setup questions of the onboarding.
- The level `max` of Gemini 4 Neon. pi-ai and Junie do not offer it for Neon.
- A Junie that runs without Central, with its own login.
- The change touches no non-goal.
