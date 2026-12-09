# Spec Delta

## ADDED Requirements

### Requirement: Junie executable
Megachat MUST start the Junie of `MEGACHAT_JUNIE`. Without it, it MUST start the first `junie` of the `PATH` outside the directory `bin` of Megachat, else the newest `acp-agents/junie/<version>/junie` of the cache directory of JetBrains, which a JetBrains IDE or Air fills from the ACP registry. A path of `MEGACHAT_JUNIE` that the user cannot run MUST give no Junie.

Tests: `test/launch.test.mjs`

#### Scenario: The newest Junie of the ACP registry
- **WHEN** the caches hold Junie `4171.7.0`, `4231.10.0` and `4231.4.0`, a `9999.0.0` that the user cannot run and a directory `latest`, and the `PATH` has no `junie`
- **THEN** Megachat takes the Junie of `4231.10.0`

#### Scenario: The PATH and the variable
- **WHEN** the `PATH` holds the directory `bin` of Megachat and a directory with `junie`, and then `MEGACHAT_JUNIE` names `custom/my-junie`
- **THEN** Megachat takes the `junie` of the `PATH`, and then `custom/my-junie`

### Requirement: Launch of a Junie child
A Junie child MUST start as `central run junie -- --acp=true`, with the directory `bin` of Megachat first on the `PATH` and `MEGACHAT_JUNIE_PATH` set to the found Junie. It MUST get no variable of Claude Code and no other `MEGACHAT_*` variable. The shim `bin/junie` MUST start that Junie with each argument of Central. Without a Junie, the launch MUST fail with `junieMissing`.

Tests: `test/launch.test.mjs`

#### Scenario: The arguments of Central
- **WHEN** Central starts the shim with `--mcp-location=/m` and `--acp=true`
- **THEN** the found Junie gets `--mcp-location=/m` and `--acp=true`

#### Scenario: No Junie
- **WHEN** Megachat finds no Junie
- **THEN** the launch of a Junie child fails with the code `junieMissing`
