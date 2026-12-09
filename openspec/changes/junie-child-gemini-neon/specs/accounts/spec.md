# Spec Delta

## MODIFIED Requirements

### Requirement: Account check
The tool `agents_accounts` MUST check Claude Code and Codex in parallel, and Junie too when Megachat finds a Junie or `children.agent` is `junie`. It MUST start each agent as a child starts, ask for `initialize` and `session/new` in the workspace of Megachat, send no prompt, and close the process after the check. The check has no project, so Claude MUST load no settings file: `settingSources` MUST be empty.

Tests: `test/accounts.test.mjs`

#### Scenario: A check without a prompt
- **WHEN** the check starts Claude Code
- **THEN** the agent gets `session/new` with the options of a child and with an empty `settingSources`, it gets no prompt, and its process stops after the check

#### Scenario: The agents of the check
- **WHEN** Megachat finds a Junie, finds no Junie, or finds no Junie and `children.agent` is `junie`
- **THEN** the check takes `claude`, `codex` and `junie`, then only `claude` and `codex`, then `claude`, `codex` and `junie`

## ADDED Requirements

### Requirement: Junie in the check
A Junie that Megachat does not find MUST give the status `failed` with the problem "Megachat found no Junie." and a fix that names the ACP registry, the `PATH` and `MEGACHAT_JUNIE`. A Junie session MUST get no options of Claude Code.

Tests: `test/accounts.test.mjs`

#### Scenario: No Junie
- **WHEN** the check takes `junie`, and the launch of Junie fails with `junieMissing`
- **THEN** Junie has the status `failed` with the login `unknown`, the problem "Megachat found no Junie." and the fix of `accounts.fix.missing.junie`

#### Scenario: A Junie that starts
- **WHEN** the check takes `junie`, and Junie opens the session
- **THEN** Junie has the status `started` with the login `unknown`, and its `session/new` has no options of Claude Code
