# Spec Delta

## MODIFIED Requirements

### Requirement: Agent of a delegated task
The user MAY delegate a task to Claude Code, Codex or Junie, and a task that only reads files to a pi child. Claude Code MUST remain the default for delegated tasks unless the setting `children.agent` selects Codex or Junie (see the capability `child-settings`).

Tests: `test/integration.test.mjs`, `test/child-settings.test.mjs`

#### Scenario: A task for Codex
- **WHEN** the main agent calls `agents_spawn` with the agent `codex`
- **THEN** the daemon launches a Codex child, and the run has the agent `codex`

#### Scenario: A task without a named agent
- **WHEN** the main agent calls `agents_spawn` without an agent
- **THEN** the child is a Claude Code child, and the description of its row in the chat starts with `Claude · ` and the name of the project

### Requirement: Continued sessions
The user MAY continue an existing Claude Code, Codex or Junie session in its registered project. One provider session MUST have at most one unfinished delegated task.

Tests: `test/integration.test.mjs`, `test/state.test.mjs`, `test/child-settings.test.mjs`

#### Scenario: An existing Codex session
- **WHEN** the main agent calls `agents_resume` with the agent `codex` and the session ID `active`
- **THEN** the child loads the session `active`, and the run is not a service session

#### Scenario: A second task for a busy provider session
- **WHEN** a run continues the provider session `existing` and another task asks to continue the same session
- **THEN** the admission fails with the code `busy`

#### Scenario: A session in another project
- **WHEN** a task asks to continue the session in the directory `/other`, which is not a registered project
- **THEN** the admission fails with the code `workspace`

#### Scenario: An existing Junie session
- **WHEN** the main agent calls `agents_resume` with the agent `junie` and the session ID of an existing Junie session in the project
- **THEN** the child loads the session with `session/load`, preserves it in the session list, and applies `children.junieModel` and `children.junieEffort`
