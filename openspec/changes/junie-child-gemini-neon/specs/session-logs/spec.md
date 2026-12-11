# Spec Delta

## MODIFIED Requirements

### Requirement: Live table of the session files
With `sessions.index` on, Megachat MUST keep a live table of each Claude Code, Codex, pi and Junie session file on the machine (excluding archived and compressed Codex files) in `sessions.sqlite`, with path, inode, size, offset, agent, session ID, `cwd`, title, timestamps and last step, and no message text.

Tests: `test/session-logs.test.mjs`

#### Scenario: The archived and the compressed Codex files stay out
- **WHEN** Codex has the plain session file of `live`, the compressed file of `cold` and the archived file of `archived`
- **THEN** the live table has a row for the file of `live` only

#### Scenario: No message text
- **WHEN** each message text of a log holds the text `textmarker`
- **THEN** the answer of `agents_running` does not hold `textmarker`

#### Scenario: A Junie log read from the end
- **WHEN** `agents_session_history` is called with `agent=junie` and `order=newest` for a Junie session in the live table
- **THEN** it returns the newest entries in time order and a cursor for older entries
