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
