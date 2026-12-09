# Spec Delta

## REMOVED Requirements

### Requirement: State with a note in v0.3.0
**Reason**: Pi Durable 1.8.0 migrates `conversation.sqlite` to the schema version 3. The migration stores the indexed strings as plain text, and it cannot be undone. A daemon of v0.3.0, or of each other build with Pi Durable 1.5.1, refuses a state of version 3 with "Megachat state was created by a newer Megachat build; update Megachat.", as the requirement "Schema version of the state" of `failure-handling` specifies. The code of v0.3.0 also calls `submit(tx, draft)`, which Pi Durable 1.6.1 renamed to `admit(tx, draft)`.
**Migration**: Keep a copy of `conversation.sqlite` before the first start of this build, if a return to an earlier build is necessary. An earlier build opens only that copy.
