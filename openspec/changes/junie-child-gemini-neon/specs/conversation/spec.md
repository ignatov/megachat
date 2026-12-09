# Spec Delta

## ADDED Requirements

### Requirement: Gemini 4 Neon through Central
The model registry MUST have the model `google-vertex/gemini-4-neon` with the name "Gemini 4 Neon", the API `google-vertex`, a context window of 1048576 tokens and reasoning. The provider `google-vertex` MUST have no other model. Its requests MUST use the key and the base URL of the route `google-vertex` of `central run pi`. The model of the provider `anthropic` MUST keep the route `anthropic`.

Tests: `test/launch.test.mjs`

#### Scenario: The routes of two providers
- **WHEN** `central run pi` gives the route `anthropic` with the key `Ka1` and the route `google-vertex` with the key `Gv2`
- **THEN** Gemini 4 Neon gets the key `Gv2` and the base URL of the route `google-vertex` from the source "JetBrains Central", Claude Opus 5.5 gets the key `Ka1`, and the provider `google-vertex` has only `gemini-4-neon`

### Requirement: Definition of Gemini 4 Neon from pi-ai
The definition of Gemini 4 Neon MUST be the definition of the registry of pi-ai, with its prices and the levels `low`, `medium`, `high` and `xhigh`. Megachat MUST hold no copy of it.

Tests: `test/launch.test.mjs`

#### Scenario: The levels of the registry
- **WHEN** the choice of the main agent picks `google-vertex/gemini-4-neon`
- **THEN** its levels are `low`, `medium`, `high` and `xhigh`
