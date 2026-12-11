# Spec Delta

## MODIFIED Requirements

### Requirement: Session search
Session search MUST include Claude Code, Codex and Junie unless the caller selects one provider. Search MUST match session titles and message text in the selected project.

Tests: `test/session-history.test.mjs`, `test/session-index.test.mjs`

#### Scenario: A search of both providers
- **WHEN** a caller searches for `Juniper` in a listed directory and selects no provider
- **THEN** the result has one page for each configured live provider

#### Scenario: A search of Junie sessions
- **WHEN** a caller searches for `Juniper` in a listed directory with `agent=junie`
- **THEN** the result returns the matching Junie sessions with truncated excerpts when needed

#### Scenario: A match in the message text
- **WHEN** a stored message of a session has the text "The old Juniper decision."
- **THEN** a search for `Juniper` gives a match with this text

#### Scenario: A directory that is not a project
- **WHEN** a caller searches in a directory that is not a listed directory
- **THEN** the search fails

### Requirement: Read-only access
Reading a stored session MUST start no model turn and MUST NOT resume that session. A child MUST be able to search Claude Code, Codex, pi and Junie through read-only tools.

Tests: `test/session-history.test.mjs`

#### Scenario: The tools of a child
- **WHEN** a child lists the tools of the history server of the daemon
- **THEN** the tools are `history`, `sessions` and `session_history`, and each tool has the read-only hint

#### Scenario: A search of a child
- **WHEN** a child calls `sessions` for a listed directory
- **THEN** the result has a page for each configured provider

#### Scenario: A Junie search of a child
- **WHEN** a child calls `sessions` and `session_history` with `agent=junie` for a listed directory
- **THEN** the server returns the matching Junie session and its entries without resuming the session
