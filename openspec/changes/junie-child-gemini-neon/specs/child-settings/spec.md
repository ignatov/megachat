# Spec Delta

## MODIFIED Requirements

### Requirement: Default agent of a child task
The setting `children.agent` MUST select the agent of a new child task without a named agent: `claude`, the default, `codex` or `junie`. It MUST refuse `pi`, because a pi child cannot change code. A follow-up and a continuation MUST stay with the agent of their session. A change MUST apply to the next child task, also in the turn that made it.

Tests: `test/settings.test.mjs`, `test/child-settings.test.mjs`

#### Scenario: The agent of the setting
- **WHEN** `children.agent` is `codex` and the main agent starts the task "first task" without a named agent
- **THEN** the run of "first task" has the agent `codex`

#### Scenario: A change in the turn that made it
- **WHEN** a turn sets `children.agent` to `claude`, then starts the task "second task" and sends the follow-up "more" to the session of the `codex` run
- **THEN** "second task" goes to `claude`, and "more" stays with `codex`

#### Scenario: The value junie
- **WHEN** `children.agent` is `junie` and the main agent starts the task "first task" without a named agent
- **THEN** the run has the agent `junie`, it completes, and it has no service record

#### Scenario: The value pi
- **WHEN** the main agent sets `children.agent` to `pi`
- **THEN** the setting refuses the value

## ADDED Requirements

### Requirement: Values of the Junie model
The setting `children.junieModel` MUST select the model of a Junie child: `gemini-4-neon`, the default, `inherit`, or a model ID of Junie. A model ID MUST have at most 100 small letters, digits, dots, dashes and underscores, and start with a small letter or a digit. It MUST have no provider, because Junie names a model by its ID. The model registry need not know the model.

Tests: `test/settings.test.mjs`, `test/child-settings.test.mjs`

#### Scenario: Model IDs of Junie
- **WHEN** the main agent sets `children.junieModel` to `inherit`, ` gemini-4-neon `, `claude-opus-5-5` or `mix.hard`
- **THEN** the setting has the value `inherit`, `gemini-4-neon`, `claude-opus-5-5` or `mix.hard`

#### Scenario: A provider or an option value
- **WHEN** the main agent sets `children.junieModel` to `Inherit`, `google-vertex/gemini-4-neon`, `gemini 4`, `-neon` or `v1:13:proxy:central:gemini-4-neon`
- **THEN** the setting refuses the value

### Requirement: Model of a Junie session
With a model ID, Megachat MUST find the value of the option `model` in the `configOptions` of the answer to `session/new` or `session/load`: the value that is the ID, else the value that ends with `:<ID>`. It MUST send that value in `session/set_config_option` with the `configId` `model` before the prompt. With `inherit`, it MUST send no model request.

Tests: `test/child-settings.test.mjs`

#### Scenario: The default model and a follow-up
- **WHEN** the option `model` of Junie holds `mix.normal`, `v1:13:proxy:central:claude-opus-5-5` and `v1:13:proxy:central:gemini-4-neon`, a task goes to `junie`, and a turn then sets `children.junieModel` to `claude-opus-5-5` and sends a follow-up
- **THEN** the task gets `v1:13:proxy:central:gemini-4-neon`, and the follow-up loads its session and gets `v1:13:proxy:central:claude-opus-5-5`, both before the prompt

#### Scenario: A preset and inherit
- **WHEN** `children.junieModel` is `mix.normal` for one task and `inherit` for the next task
- **THEN** the first Junie child gets `mix.normal`, and the second one gets no model request

### Requirement: Refused Junie model
When no value of the option `model` holds the model ID, the run MUST fail before the prompt, with a message that names the value, and with no continuation. `children.permissionMode` MUST NOT change a Junie child.

Tests: `test/child-settings.test.mjs`

#### Scenario: A model that Junie does not list
- **WHEN** `children.junieModel` is `gemini-9-xenon` and the option `model` of Junie holds only `mix.normal` and `v1:13:proxy:central:gemini-4-neon`
- **THEN** the run ends as `interrupted` with a message that names `gemini-9-xenon`, Megachat sends no model request and no prompt, and the run gets no continuation

### Requirement: Junie model in the rules of the main agent
The rules of the main agent MUST give the value of `children.junieModel` and of `children.junieEffort`, say that the default model is Gemini 4 Neon and that `inherit` leaves the model to the settings of Junie, say that the effort `inherit` gives the recommended effort of the model and which efforts Gemini 4 Neon allows, and say that Megachat cannot search, read or resume a Junie session that it did not start.

Tests: `test/child-settings.test.mjs`

#### Scenario: The default value
- **WHEN** `settings.json` has no key `children.junieModel`
- **THEN** the setting has the value `gemini-4-neon` with the source `default`, and the section `settings` of the main agent says that a Junie child uses `gemini-4-neon` and the effort `inherit`

### Requirement: Values of the Junie effort
The setting `children.junieEffort` MUST select the effort of a Junie child: `inherit`, the default, `low`, `medium`, `high`, `xhigh` or `max`. It MUST refuse each other value.

Tests: `test/settings.test.mjs`

#### Scenario: Efforts of Junie
- **WHEN** the main agent sets `children.junieEffort` to `inherit`, ` xhigh `, `low` or `max`
- **THEN** the setting has the value `inherit`, `xhigh`, `low` or `max`

#### Scenario: Other values
- **WHEN** the main agent sets `children.junieEffort` to `Inherit`, `XHIGH`, `none`, `minimal`, `exhigh` or an empty text
- **THEN** the setting refuses the value

### Requirement: Effort of a Junie session
With an effort other than `inherit`, Megachat MUST send it in `session/set_config_option` with the `configId` `effort` after the model request and before the prompt, also in a follow-up and in a continuation that loads the session, because a change of the model resets the effort of Junie. With `inherit`, Megachat MUST send no effort request. The setting MUST NOT change a Claude, Codex or pi child.

Tests: `test/child-settings.test.mjs`

#### Scenario: The effort xhigh and a follow-up
- **WHEN** `children.junieEffort` is `xhigh`, Junie gives Gemini 4 Neon the efforts `medium`, `low`, `high` and `xhigh`, a task goes to `junie`, and a follow-up goes to its session
- **THEN** the task and the follow-up each get `model=v1:13:proxy:central:gemini-4-neon` and then `effort=xhigh`, both before the prompt

#### Scenario: The model inherit and the effort inherit
- **WHEN** `children.junieModel` is `inherit` and `children.junieEffort` is `high` for one task, and `children.junieModel` is `gemini-4-neon` and `children.junieEffort` is `inherit` for the next task
- **THEN** the first task gets only `effort=high`, and the second task gets only the model request

### Requirement: Allowed Junie effort
The effort MUST be one of the efforts that Junie gives for the model in `_meta.jetbrains.air.reasoningEfforts.values` of the value of the model. Without that list, it MUST be one of the values of the option `effort`. The options MUST be those of the answer to the model request, else those of the answer to `session/new` or `session/load`.

Tests: `test/child-settings.test.mjs`

#### Scenario: The efforts of the model
- **WHEN** Junie gives Gemini 4 Neon the efforts `medium`, `low`, `high` and `xhigh`, and `children.junieEffort` is `xhigh`
- **THEN** Megachat sends `effort=xhigh`

### Requirement: Refused Junie effort
When the model of a Junie session does not allow the effort, or Junie refuses the effort request, the run MUST fail before the prompt with a message that names the effort and the model, and with no continuation.

Tests: `test/child-settings.test.mjs`

#### Scenario: An effort that the model does not allow
- **WHEN** `children.junieEffort` is `max` and Junie gives Gemini 4 Neon the efforts `medium`, `low`, `high` and `xhigh`
- **THEN** the run ends as `interrupted` with a message that names `max` and `gemini-4-neon`, Megachat sends only the model request and no prompt, and the run gets no continuation

#### Scenario: An effort that Junie refuses
- **WHEN** `children.junieEffort` is `xhigh`, Junie gives no efforts of Gemini 4 Argon, and Junie refuses the effort request
- **THEN** the run ends as `interrupted` with a message that names `xhigh` and `gemini-4-argon`, and Megachat sends no prompt
