# PatchCage vendor of pi

This tree is a **vendored fork** of [earendil-works/pi](https://github.com/earendil-works/pi) (MIT).

| Field | Value |
| --- | --- |
| Upstream | https://github.com/earendil-works/pi |
| Pinned SHA | `145f6b3a1f9239e82e587ad60a17290227ae1b55` |
| Upstream tag at pin | v1.12.0 |
| License | MIT, Copyright (c) 2026 Earendil Inc. — see `LICENSE` |

## What we changed for PatchCage

- Nested `cli/.git` is removed so this is a vendor tree, not a submodule.
- Nested `cli/.husky`, `scripts/git-hooks.mjs` invocations from root `build`, and the root `"prepare"` script are removed. Always `npm install --ignore-scripts` in this directory so git hooks cannot install into the parent PatchCage repo.
- Dropped `apps/`, `packages/server`, and `packages/evals` (and the root `eval` script). Restore them from upstream if you need those packages.
- Example-extension workspaces are not installed (files remain under `packages/coding-agent/examples/extensions/`).
- Root `build` / `build:offline` use the v1.12.0 workspace order (`telemetry`, `schema`, `chord`, `tui`, `codemode`, `mcp`, `ai`, `durable`, `env`, `agent`, `coding-agent`).
- Coding-agent `piConfig.name` is `patchcage`, `piConfig.configDir` is `.patchcage`, bin is `patchcage`. npm package name stays `@earendil-works/pi-coding-agent`.
- Root `package-lock.json` must not keep stale `apps/*` / `packages/evals` / `packages/server` / example-workspace entries after those trees are dropped. Regenerate the coding-agent install lock with `npm run install-lock:coding-agent`, then verify with `npm run check:install-lock:coding-agent`.
- Root `tsconfig.json` retains v1.12.0 source paths and excludes the uninstalled example-extension workspaces.
- `packages/coding-agent` `build:binary` outfile is `dist/patchcage`. That script is not on the default `npm run build` path.
- Default bare `patchcage` launches the full Pi `v1.12.0` CLI (`--shared` / `--attach` / `--gui-only` opt into the shared Harness host; no blocking browser-link startup announcement).
- PatchCage retains shared terminal/Web UI sessions, local-model onboarding, sandbox checks, `/forge`, `/compat`, REA/ARTEX tools, and bundled prompt templates.
- REA MCP (`rea_list_tools` / `rea_call_tool`) uses `@earendil-works/pi-mcp` (`McpClient` + `StdioTransport` with `inheritEnv: false`, `stderr: "pipe"`), dropping the external `@modelcontextprotocol/client` dependency.
- `/jailbreak` (alias `/profile`) retains exact prompt replacement through tool changes, model switches, and reload by hooking `AgentSession.setSystemPromptOverride()` into v1.12.0's `forceSystemPrompt` projection (`_installAgentForcedPromptProjection()`); `/jailbreak off` restores the base prompt. Sandbox profiles remain independent.
- ARTEX handoffs retain the native Yes/No question, one task creation, and `artex_task_watch` or `/artex task-watch` monitoring.
- Upstream v1.12.0's hardcoded `PI_GOOGLE_AI_ULTRA_CLIENT` OAuth client ID/secret in `packages/coding-agent/src/core/client-identity.ts` is removed per upstream's fork policy; Google AI Ultra is registered only when `PATCHCAGE_GOOGLE_AI_ULTRA_CLIENT_ID` and `PATCHCAGE_GOOGLE_AI_ULTRA_CLIENT_SECRET` are set.

## Privacy / network (unchanged upstream defaults)

Interactive start can still hit `https://pi.dev/api/latest-version`. `update --self` can nag toward installing upstream `@earendil-works/pi-coding-agent`. Print-mode (`--print --no-tools --no-session`) does not hit those paths.

Mitigations:

- `--offline` or `PI_OFFLINE=1` skips the version check and other gated network.
- Upstream v1.12.0 removed `PI_TELEMETRY` / `enableInstallTelemetry` install telemetry.
- Generic TUI logging is opt-in upstream. PatchCage callers pass `getAgentDir()` explicitly, retaining the PatchCage log location.

## Config dirs (intended coexistence)

Do not rename these in this cut:

| Path | Owner |
| --- | --- |
| `~/.patchcage/agent/` (or `PATCHCAGE_CODING_AGENT_DIR`) | Agent secrets and user config (`auth.json`, sessions) |
| `<cwd>/.patchcage/runs/` | Engine evidence bundles |
| `<cwd>/.patchcage/settings.json` (and npm/git/extensions) | Agent **project** config if you run the TUI in that repo |

The parent `.gitignore` ignores `.patchcage/` wholesale. Engine policy treats `.patchcage/` as a control dir. Secrets stay under `~/.patchcage/agent/` unless cwd is `$HOME`.

`install-lock/` pins **upstream** registry tarballs (`@earendil-works/pi-*@1.12.0`) and copies `bin.patchcage` from this tree. It is not a publishable PatchCage package. Do not `npm ci` from `install-lock/` expecting vendored sources. Upstream no longer uses the old npm shrinkwrap artifact.

## Upgrade notes

1. Fetch the desired upstream SHA: `git clone --depth 1` then `git rev-parse HEAD`, or `git fetch` + checkout in a throwaway clone.
2. Diff this tree against that SHA, re-apply the PatchCage strip/rebrand above, and keep `LICENSE`.
3. Hydrate the gitignored provider data from the hash-verified catalog pinned in `nix/model-catalog.json`, using `packages/ai/scripts/hydrate-model-catalog.ts`. A subsequent approved `build:offline` uses that release catalog without refreshing it.
4. Do not run `npm install` without `--ignore-scripts` until you have confirmed there is no nested `.git` and no `prepare`/husky hook that would touch the parent repo.
5. Do not run the upstream `eval` / `publish` / `local-release` scripts unless you have restored `packages/server` and `packages/evals`.

## Historical checks at v0.84.4 (not v1.5.0 evidence)

- `node packages/coding-agent/dist/bundle/cli.js --help` prints `patchcage`, not `pi`.
- Print-mode smoke against local Ollama (`http://127.0.0.1:11434/v1`, dummy `apiKey`) used `gpt-oss:120b-cloud`. That tag is **cloud-routed**: Ollama on localhost still proxies the request to ollama.com. Several other `*-cloud` tags listed in `ollama list` (`glm-4.6:cloud`, `glm-4.7:cloud`, `qwen3-coder:480b-cloud`, …) return HTTP 410 retired. This machine still has **only** `:cloud` tags; llama.cpp `:8080` is empty. Phase 4 "local model" means the OpenAI-compatible endpoint was localhost; the weights for that smoke were not. To re-verify with on-machine weights, install a tag **without** `:cloud` (do not pull a large model just for this), add it to `~/.patchcage/agent/models.json`, and rerun print-mode as in the root README Status section. The CLI has no `--base-url`.

## Expected-red coding-agent vitest

`cd packages/coding-agent && npx vitest run` is **not** green after the PatchCage rebrand. Do not rewrite the upstream suite to match. Failures fall into two buckets:

1. **Rebrand.** Tests still assert `.pi`, `PI_CODING_AGENT_DIR`, `"not a valid pi session"`, or the upstream `pi` bin name. Those strings are intentionally `patchcage` / `.patchcage` / `PATCHCAGE_CODING_AGENT_DIR` in this tree.
2. **Host tools.** A few files (`tools.test.ts`, regressions 3302/3303) need `fd` on PATH. That is an upstream test dependency, not a PatchCage omission.

`packages/tui` node tests are green.

## Leftover upstream residue (keep)

These files remain because this is a vendor tree, not a rewrite. Do not strip them in this cut:

- `.github/workflows/*` — upstream CI; PatchCage does not run it.
- `.pi/` — upstream editor/agent config for the pi repo itself.
- `tui-plan.md`, `pi-test.{sh,bat,ps1}`, `test.sh` — upstream helper scripts.

Re-evaluate only when rebasing onto a new pin.
