# Tasks

## 1. Gemini 4 Neon

- [x] 1.1 Add `GEMINI_MODELS` and the provider `google-vertex` with the route `google-vertex` of `central run pi` to `models()` (`src/CentralConfigurationService.mjs`).
- [x] 1.2 Offer the models of `google-vertex` in the choice of the main agent (`src/Settings.mjs`).
- [x] 1.3 Add the case of the registry and of the choice to `test/launch.test.mjs`, with the `Tests:` lines.

## 2. Junie

- [x] 2.1 Add `findJunie`, `junie()` and the launch `central run junie -- --acp=true` (`src/CentralConfigurationService.mjs`), and the shim `bin/junie`.
- [x] 2.2 Add `junie` to `CHILD_AGENTS` and the setting `children.junieModel` (`src/Settings.mjs`), and accept the agent in the state (`src/MegachatState.mjs`).
- [x] 2.3 Send the value of the model option of Junie before the prompt (`junieModelValue` of `src/AcpRunService.mjs`).
- [x] 2.4 Check Junie in `agents_accounts` when Megachat finds it or the setting selects it (`src/AgentAccountCheck.mjs`, `src/main.mjs`).
- [x] 2.5 Give the name Junie to the rows and the transcripts, and `junie` to `agents_list` (`src/AcpBridge.mjs`, `src/ChildTranscript.mjs`, `src/PiMegachatService.mjs`).
- [x] 2.6 Add each new string to `resources/Megachat.properties`.
- [x] 2.7 Add the cases to `test/child-settings.test.mjs`, `test/accounts.test.mjs`, `test/launch.test.mjs`, `test/settings.test.mjs` and `test/project-settings.test.mjs`, with the `Tests:` lines.

## 3. Documents and checks

- [x] 3.1 Update `README.md`.
- [x] 3.2 Record the real runs of Gemini 4 Neon and Junie in `docs/manual-checks.md`.
- [x] 3.3 Run `npm test` and `npm run test:bundle`, because the bundle gets the Vertex adapter of pi-ai.
- [x] 3.4 Run `npm run test:package`, because the change adds the shim `bin/junie`.
- [x] 3.5 Run `openspec validate --all --strict`.
- [x] 3.7 Move pi-ai, chord, pi-durable and pi-schema to 1.8.0, and take the definition of Gemini 4 Neon from the registry of pi-ai (`GEMINI_MODELS`), so Neon has the level `xhigh`.
- [x] 3.8 Add the setting `children.junieEffort`, and send its effort after the model of a Junie session (`junieEffortAllowed` of `src/AcpRunService.mjs`), with the strings, the README and the tests.
- [x] 3.9 Record the real runs of `XHIGH` through Central and of the effort `xhigh` of Junie in `docs/manual-checks.md`.
- [x] 3.10 Follow the breaking changes of Pi Durable 1.6.1 to 1.8.0 (`admit`, the tagged result of `beforeCompact`, `flushDir`), and remove the requirement and the test of a daemon of v0.3.0 on a state of this build.
- [x] 3.11 Add `JunieSessionSource` and `JunieSessionHistoryService` for live and indexed Junie session search, history reading (`agents_sessions`, `agents_session_history`, child MCP tools, `order: "newest"`), and `agents_resume` with `children.junieModel` and `children.junieEffort`, with strings, README, OpenSpec deltas and tests.
- [x] 3.12 Add Junie support to `agents_running`, `agents_stop`, `sessions.notes`, `agents_archive` (`session_metadata.json`, `junie junie://sessions/<id>`, read-only Air checks), and Air service-session / task-session records (`children.showInProject`, `rowSession`), with strings, README, `docs/air-contract.md`, OpenSpec deltas and tests.
- [ ] 3.6 By hand in Air: pick Gemini 4 Neon in the choice of the main agent, send a prompt, and delegate a small task with `agent=junie`. Record it in `docs/manual-checks.md`.
