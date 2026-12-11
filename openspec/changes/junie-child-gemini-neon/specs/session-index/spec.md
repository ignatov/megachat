# Spec Delta

## MODIFIED Requirements

### Requirement: Setting of the index
With the setting `sessions.index` on, Megachat MUST keep an index of the past Claude Code, Codex, pi and Junie sessions in `sessions.sqlite` in the state directory. The default MUST be on. A stored value MUST win over the default. A file of an earlier build can keep off (see the requirement "Settings file of an earlier build" of the capability `settings`).

Tests: `test/session-index.test.mjs`, `test/settings.test.mjs`

#### Scenario: The default value
- **WHEN** the state directory has no `settings.json`
- **THEN** `sessions.index` is `on` with the source `default`

#### Scenario: A stored off
- **WHEN** `settings.json` holds the onboarding `done`, `defaults` 2 and the value `off` of `sessions.index`
- **THEN** the output of `agents_settings` with `get` gives the state `off` for the index, and Megachat opens no session file

#### Scenario: The setting on
- **WHEN** the setting `sessions.index` is on, and a listed directory has one Claude Code session and one pi session
- **THEN** `sessions.sqlite` is in the state directory, and the output of `agents_settings` with `get` gives 2 sessions for the index

### Requirement: Sources of the index
The sources MUST be `~/.claude/projects/<encoded cwd>/<session ID>.jsonl`, `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` or `$CODEX_HOME/sessions`, the archived Codex sessions `~/.codex/archived_sessions/rollout-*.jsonl` or `$CODEX_HOME/archived_sessions`, `~/.pi/agent/sessions/--<path>--/*.jsonl` or `PI_CODING_AGENT_SESSION_DIR`, and `~/.junie/sessions/<sessionId>/events.jsonl` or `$JUNIE_HOME/sessions`.

Tests: `test/session-index.test.mjs`

#### Scenario: The default roots
- **WHEN** the home directory is `/home/user`, and no variable of a provider is set
- **THEN** the roots are `/home/user/.claude/projects`, `/home/user/.codex/sessions`, `/home/user/.codex/archived_sessions`, `/home/user/.pi/agent/sessions` and `/home/user/.junie/sessions`

#### Scenario: The variables of the providers
- **WHEN** `CODEX_HOME` is `/cx`, `PI_CODING_AGENT_SESSION_DIR` is `/pi` and `JUNIE_HOME` is `/jn`
- **THEN** the roots of Codex, pi and Junie are `/cx/sessions`, `/cx/archived_sessions`, `/pi` and `/jn/sessions`
