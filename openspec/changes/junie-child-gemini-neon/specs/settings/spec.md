# Spec Delta

## MODIFIED Requirements

### Requirement: Model and reasoning level
A model MUST be valid only when the model registry knows it, except a model of `children.claudeModel`, of `children.codexModel` or of `children.junieModel`. A reasoning level MUST be a level of pi-ai that the model supports.

The output of `get` MUST list each model of the registry with the prices of its model data, and one note with the measurement of Claude Opus 5.5. It MUST give no measurement of another model.

Tests: `test/settings.test.mjs`

#### Scenario: A model that the registry does not know
- **WHEN** the registry has only the models `faux/fast` and `faux/deep`, and the agent sets `coordinator.model` to `anthropic/claude-opus-5-5`
- **THEN** the tool refuses the value

#### Scenario: A model of a child that the registry does not know
- **WHEN** the registry does not know `anthropic/claude-unknown-9` and `openai/gpt-unknown-9`, and the agent sets `children.claudeModel` and `children.codexModel` to them
- **THEN** the tool stores each value

#### Scenario: A level that the model does not support
- **WHEN** the model is Claude Opus 5.5 and the agent sets `coordinator.thinking` to `off`
- **THEN** the tool refuses the value, and `get` gives the levels `low`, `medium`, `high`, `xhigh` and `max`

#### Scenario: The models with their prices
- **WHEN** the agent calls `agents_settings get`
- **THEN** `coordinator.model` lists `faux/fast` and `faux/deep`, `faux/deep` has the prices `input` 4, `output` 20, `cacheRead` 0.2 and `cacheWrite` 5, and the note says that the median turn of `anthropic/claude-opus-5-5` took 2.8 s and cost about 0.013 USD

#### Scenario: A model of a Junie child that the registry does not know
- **WHEN** the registry has only the models `faux/fast` and `faux/deep`, and the agent sets `children.junieModel` to `claude-opus-5-5`
- **THEN** the tool stores the value

## ADDED Requirements

### Requirement: Gemini 4 Neon in the choice of the main agent
The choice of the main agent in Air MUST offer each model of the provider `google-vertex` of the registry next to the Claude Fable, Opus and Sonnet models. A choice of `google-vertex/gemini-4-neon` MUST store it in `coordinator.model`, and the level `low` MUST stay. The choice MUST offer the levels of Gemini 4 Neon: `low`, `medium`, `high` and `xhigh`.

Tests: `test/launch.test.mjs`

#### Scenario: The choice of Gemini 4 Neon
- **WHEN** the registry of Central has Gemini 4 Neon, and Air picks `google-vertex/gemini-4-neon`
- **THEN** the choice offers `google-vertex/gemini-4-neon` with the name "Gemini 4 Neon", the model is `google-vertex/gemini-4-neon`, and the levels are `low`, `medium`, `high` and `xhigh` with `low` as the value

### Requirement: Level xhigh of Gemini 4 Neon
A choice of the level `xhigh` for Gemini 4 Neon MUST stay. A stored level `max` MUST become `xhigh` after a choice of Gemini 4 Neon, because Neon has no `max`.

Tests: `test/launch.test.mjs`

#### Scenario: The level xhigh and the level max
- **WHEN** Air picks the level `xhigh` for Gemini 4 Neon, then Claude Opus 5.5 with the level `max`, then Gemini 4 Neon again
- **THEN** the level is `xhigh` after the first choice, and `xhigh` after the last choice
