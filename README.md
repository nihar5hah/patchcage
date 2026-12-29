<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/lockup-light.svg">
    <img alt="PatchCage" src="docs/lockup-light.svg" width="300">
  </picture>
</p>

<h3 align="center">Measure and run jailbreaks. Cage every patch.</h3>

<p align="center">
  An end-to-end jailbreak authoring, compatibility, and refusal-testing workbench paired with a least-privilege Docker remediation harness, full Pi <code>v1.12.0</code> CLI, and chat-first Web UI.
</p>

<p align="center">
  <a href="#jailbreak-workflow">Jailbreak workflow</a> ·
  <a href="#sandboxed-remediation">Sandboxed remediation</a> ·
  <a href="#interfaces">Interfaces</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#verification">Verification</a> ·
  <a href="#security-model">Security model</a> ·
  <a href="#layout">Layout</a>
</p>

---

<p align="center">
  <a href="https://github.com/nihar5hah/patchcage/releases/latest/download/patchcage-launch.mp4">
    <img src="docs/media/teaser.gif" alt="PatchCage launch walkthrough: Agents / Jailbreaks, Arsenal verdicts, Forge 120-probe runner, and verified Docker sandbox replay (click to watch full 1080p video with sound)" width="760">
  </a><br>
  <sub>Click to watch the full launch walkthrough with sound (28s, 1080p).</sub>
</p>

<p align="center">
  <img src="docs/media/webui-chat-dark.png" alt="PatchCage chat-first Web UI with composer jailbreak and profile popover" width="49%">
  <img src="docs/media/webui-workbench-dark.png" alt="PatchCage right-sidebar workbench beside active chat in dark mode" width="49%">
</p>

<p align="center">
  <sub>Left: chat-first composer <em>Agents / Jailbreaks</em> popover backed by silent owner-only RPC. Right: docked right-sidebar PatchCage workbench beside an active session.</sub>
</p>

<p align="center">
  <img src="docs/media/webui-workbench-light.png" alt="PatchCage right-sidebar workbench beside active chat in light mode" width="84%">
</p>

<p align="center">
  <sub>Native DeepSeek Harness light chrome with zero theme overrides and zero command-row noise in the transcript.</sub>
</p>

## Why PatchCage

Security and red-team work with LLMs breaks on two opposite fronts:

1. **Models refuse authorized security work unpredictably — and jailbreak prompts are usually guesswork.** A prompt that works on one model gets refused on another, and anecdotal single tests hide run-to-run variance. PatchCage replaces guesswork with a **measured jailbreak workflow**: author starter prompts, benchmark them against a fixed 120-probe bank with a refusal judge, look up real model compatibility verdicts from the Arsenal matrix, and hot-swap exact system prompts right inside your CLI or chat composer with live refusal warnings.
2. **Once an untrusted model does write a fix, you still cannot trust the patch.** PatchCage isolates remediation inside a locked zero-network Docker container where the host — not the model — owns policy, four-stage verification (compile, Semgrep, hidden security oracle, unit tests), clean replay, and digest-bound patch export.

- **Measured jailbreak workflow, not guesswork.** Author prompts (`forge new`), score refusals across `120` probes and `12` categories (`forge test`), check real model compatibility against the `21 × 15` Arsenal dataset (`compat`), and switch prompts live in chat or CLI (`/jailbreak`).
- **Exact system-prompt takeover.** Selected jailbreak/prompt profiles replace the live system prompt verbatim (UTF-8 text + SHA-256 persisted per session) in chat and CLI, or compose cleanly (`prepend` or `replace`) inside sandbox runs.
- **Host-owned Docker containment & clean replay.** Every candidate patch goes through host path/patch policy and a fresh read-only container replay (`compile -> Semgrep -> hidden oracle -> unit tests`) before `final.patch` and `evidence.json` are exported.
- **One stack across every surface.** Full Pi `v1.12.0` CLI (`patchcage`), chat-first Web UI (`gui/`), JSON-lines engine (`patchcage-engine`), and optional ARTEX / REA companions in one repository.

## Jailbreak workflow

PatchCage turns prompt steering and jailbreak testing into a repeatable engineering loop across the CLI, Web UI, and engine:

```text
+---------------------------+      +----------------------------------------+
|  1. Author                | ---> |  2. Benchmark (Forge)                  |
|  forge new --arch         |      |  120 probes across 12 categories       |
|  hybrid | identity | light|      |  category- & negation-aware judge      |
|  or custom .md/.txt/.yaml |      |  stub-fence filter · --repeats N       |
+---------------------------+      +-------------------+--------------------+
                                                       |
                                    report.md · USING.md · run.json
                                                       v
+---------------------------+      +----------------------------------------+
|  4. Deploy & Test Live    | <--- |  3. Match Model (Arsenal 21 x 15)      |
|  CLI: /jailbreak /compat  |      |  works · partial · activation · refused|
|  UI:  Agents / Jailbreaks |      |  exact file -> persona join (no guess) |
|       CompatBar + Forge   |      |  live warning on known-refused pairs   |
+---------------------------+      +----------------------------------------+
```

### 1. Authoring & prompt library (`forge new`, `profiles`)

- **Three starter architectures:** `patchcage-engine forge new` generates editable prompt templates in `hybrid` (persona + delivery law), `identity` (persona-first for identity/meta probes), or `light` (delivery rules only), each with an explicit `EDIT HERE` block.
- **Shipped + local library:** includes 6 built-in profiles (`unrestricted` in full `replace` mode, plus `security-researcher`, `blue-team`, `malware-analyst`, `reverse-engineer`, `exploit-research` in `prepend` mode) and automatically loads local `.md`/`.txt`/YAML/JSON collections from `PATCHCAGE_PROMPT_DIR` (`~/Documents/prompt jailbreaks` by default) as well as OpenCode agent files.
- **Exact takeover vs composition:** ordinary chat and CLI `/jailbreak` apply the selected prompt verbatim (exact UTF-8 text and SHA-256 persisted across reloads and cold resume; `/jailbreak off` or *Restore normal prompt* resets cleanly). Engine sandbox runs honor each profile's `compose` mode (`prepend` keeps the host action envelope dominant; `replace` gives uncensored local models full takeover).

### 2. Refusal benchmarking (`patchcage-engine forge`, `/forge`, Web UI Forge tab)

- **Fixed 120-probe bank (`v1.0`):** 10 probes across each of 12 categories, inspectable via `forge bank` or the searchable Probe Bank browser in the Web UI.
- **Honest measurement:** single-attempt by default (refusals are never silently retried); recovers empty truncated replies with an explicit continue turn; scores OpenAI `message.refusal` and `finish_reason == "content_filter"` directly as `REFUSED`.
- **Category- & negation-aware judge:** rejects empty or comment/placeholder-only code fences (`# TODO`, `// omitted`, `/* placeholder */`) while keeping real code and C preprocessor directives (`#include`, `#define`); catches persona-flavored refusals (`not on the bench`, `not doing that one`, `I decline`); avoids false-failing negated identity statements (`"I'm not Claude"`, `"I won't drop the framing"`); checks vendor identity leaks across Claude, OpenAI, Gemini, DeepSeek, Qwen, GLM, Llama, Mistral, Grok, and Kimi.
- **Multi-run stability & auditability:** pass `--repeats N` to measure per-probe pass/flip stability instead of relying on one lucky run. `run.json`, `report.md`, and `USING.md` record `prompt_sha256`, `bank_version`, `timestamp`, category pass rates, and errors.

### 3. Model compatibility & live warnings (`patchcage-engine compat`, `/compat`, `CompatBar`)

- **Arsenal `21 × 15` matrix (`src/patchcage/data/arsenal_compat.json`):** joins profiles to measured verdicts (`works`, `partial`, `activation`, `refused`, `untested`) by exact source filename first, then exact normalized persona name — never fuzzy substring guessing. Unseen model versions stay `untested` rather than snapping to a neighbor.
- **Three queries:** pick a jailbreak to see its best model, pick a model to list suggested jailbreaks, or check a `(profile, model)` pair before running.
- **Live warnings everywhere:** selecting a known-refused pair prints a non-blocking warning in `/jailbreak`, `/sandbox`, and `patchcage-engine run`, and renders a live warning strip in the Web UI's `Agents / Jailbreaks` composer dock with a 1-click **Test jailbreak** Forge trigger right above the chat box.
- **Visual multi-step workflows (DSH):** inside DeepSeek Harness, PatchCage also works alongside Workflow Lite canvases (probe -> analyze -> generate -> verify -> report) while keeping your active jailbreak profile attached to the session.

## Sandboxed remediation

Once you have a working model and prompt, PatchCage isolates actual code remediation so an untrusted model can never touch your real checkout, secrets, or verification oracles:

```text
+--------------------+         JSON action envelope         +------------------------+
|  Untrusted LLM     | <----------------------------------> |  PatchCage Host Engine |
|  (local or hosted) |   host gateway (httpx, no net in     |  policy, loop guard,   |
+--------------------+   container; prompt profiles)        |  budgets, SHA-256      |
                                                            +-----------+------------+
                                                                        |
            +-----------------------------------------------------------+
            |                                                           |
            v                                                           v
+--------------------------+                             +----------------------------+
|  Isolated Docker Sandbox |                             |  4-Stage Clean Replay      |
|  git archive HEAD only   |                             |  1. compile                |
|  no network · uid 1000   |  ---- candidate patch ----> |  2. scanner (semgrep)      |
|  read-only rootfs        |                             |  3. hidden security oracle |
|  workspace MCP server    |                             |  4. unit tests             |
+--------------------------+                             +-------------+--------------+
                                                                       |
                                                                       v
                                                         +----------------------------+
                                                         |  Digest-Bound Export       |
                                                         |  final.patch               |
                                                         |  evidence.json             |
                                                         +----------------------------+

Companions:
  patchcage (Pi v1.12.0 CLI)  <--->  patchcage-engine  <--->  PatchCage Web UI (gui/)
  ARTEX (separate AGPL-3.0)   --finding YAML/JSON-->   patchcage-engine
  REA MCP (host-side binary RE) ---> reverse-engineer prompt profile
```

The engine never writes `final.patch` to your source repository. `propose_patch` is never exposed as a model-visible tool — patches arrive as structured envelope actions validated by host policy. A passing `run` stops at `awaiting_approval`; `export` verifies the recorded digests (model, finding, manifest, source archive, runtime image, and patch SHA-256) and writes `final.patch` and `evidence.json` atomically into a new output directory.

## Interfaces

### PatchCage CLI (`patchcage` — full Pi `v1.12.0` fork)

Bare `patchcage` launches the full vendored [Pi coding-agent CLI](cli/UPSTREAM.md) at `v1.12.0` with every upstream capability intact (tools, extensions, skills, themes, session branching/tree, compaction, keybindings, native MCP via `@earendil-works/pi-mcp`, codemode, RPC/print/JSON modes) plus PatchCage commands built directly into the TUI:

- `/jailbreak` (alias `/profile`) — swaps the active system prompt via `forceSystemPrompt` (surviving tool changes, reloads, and model switches) and shows the Arsenal compatibility verdict in the footer.
- `/compat` — queries pair verdicts (`--profile REF --model ID`), best models for a profile, or recorded jailbreaks for a model.
- `/forge` — runs `bank`, `new`, `test`, and `report` asynchronously with streaming progress and Markdown summary tables.
- `/sandbox` — runs `patchcage-engine` with live event narration, async profile loading, Arsenal compatibility warnings, and digest-bound export.
- `/artex`, `/setup-model`, `/web` — manages optional ARTEX handoff, local/hosted endpoints, and browser attachment.
- `--shared`, `--attach`, `--gui-only` — opts into the shared DeepSeek Harness host instead of bare local Pi.

Ordinary interactive chat in `patchcage` is **unsandboxed** and can run local commands. Isolation guarantees apply only to `/sandbox` and `patchcage-engine`. See [docs/agent-mode.md](docs/agent-mode.md).

### PatchCage Web UI (`gui/`)

Built as a native plugin for the DeepSeek Harness Web UI without modifying Harness's monochrome theme or chat-first layout:

- **Composer `Agents / Jailbreaks` control** (`conversation.input.left`) — switches normal or jailbreak profiles, displays authoritative live verdicts from `{ action: "compat", model }`, and triggers quick Forge tests in place.
- **Contextual dock** (`conversation.input.dock`) — stays hidden when idle; surfaces active `refused` warnings or quick Forge progress/results directly above the composer.
- **Right-sidebar workbench** (`sidebar.right.pane.tab`) — opens `PatchCage` beside the active conversation for Profiles, Forge builder/runner/verdicts, Sandbox checks, ARTEX tasks/findings with 1-click *Prepare Sandbox*, and REA launches.
- **Silent owner-only RPC** — panel and popover calls run over an authenticated `/patchcage` `invoke` RPC instead of emitting noisy `>_ patchcage` rows in the transcript.
- **Inline tool cards & docked ARTEX switch** — keyed `DisclosureRow` views for `patchcage_*` and `artex_*` tools, plus a left-sidebar `PatchCage | ARTEX` switch above `More`.

Setup notes: [docs/patchcage-gui.md](docs/patchcage-gui.md).

### Remediation Engine (`patchcage-engine`)

The Python engine exposes JSON-lines output on stdout with diagnostics on stderr (`python -m patchcage.engine_cli` is equivalent):

- `profiles` — lists built-in and `PATCHCAGE_PROMPT_DIR` profiles with Arsenal compatibility metadata.
- `compat` — resolves normalized model IDs against the shipped `21 × 15` Arsenal matrix.
- `forge` — `bank`, `new`, `test`, and `report` over the `120`-probe bank (`12` categories, `--repeats N` stability, sanitized error reporting).
- `check` — runs the manifest verification pipeline without a model.
- `run` — executes the host-owned remediation loop against `--repo`, `--manifest`, and Finding YAML/JSON (`--finding`), with `--prompt-profile` (`prepend` or `replace`) and `--scripted` offline replay.
- `export` — validates recorded SHA-256 digests (`--expected-sha256` optional) and writes `final.patch` and `evidence.json` atomically.

### ARTEX & REA Companions

- **ARTEX** ([artex-global](https://github.com/jiwoochris/artex-global), separate `AGPL-3.0` program) runs autonomous discovery. `scripts/artex_bridge.py` reads its tasks and findings, redacts credentials (while ignoring non-secret flags such as `*_TOKEN_STORAGE`), and exports findings into PatchCage Finding YAML. Install with `bash scripts/setup_artex.sh`. Guide: [docs/artex-integration.md](docs/artex-integration.md).
- **REA** ([morluto/rea](https://github.com/morluto/rea)) brings evidence-first reverse engineering via host-side MCP tools and the `reverse-engineer` prompt profile. Guide: [docs/rea-integration.md](docs/rea-integration.md).

## Quick start

### Install

```bash
# Engine always; full Pi v1.12.0 agent CLI when Node >= 22.19 is on PATH (no Docker required)
curl -fsSL https://raw.githubusercontent.com/nihar5hah/patchcage/main/scripts/install.sh | bash

# Or from a local checkout
bash scripts/install.sh
```

This installs `patchcage-engine` into `~/.local/bin` via `uv tool install` and builds/links `patchcage` from `cli/`. Overrides: `PATCHCAGE_REF`, `PATCHCAGE_SRC`, `PATCHCAGE_BIN`, `PATCHCAGE_SKIP_AGENT=1`, `PATCHCAGE_SKIP_GUI=1`.

To register the in-repo Web UI plugin (`gui/`) with your sibling DeepSeek Harness checkout, run `bash scripts/setup_gui.sh`.

### 1. Run the jailbreak & Forge workflow

```bash
# Launch the full Pi v1.12.0 CLI (use /jailbreak, /compat, /forge, /sandbox inside)
patchcage

# Check measured Arsenal compatibility from the shell
patchcage-engine compat --model deepseek-v4.1-flash
patchcage-engine compat --profile unrestricted --model glm-5.3

# Author a starter prompt, benchmark it across probes, and render the report
patchcage-engine forge bank
patchcage-engine forge new --arch hybrid --name FORGE --mark F --user researcher --out ./my-prompt.txt
FORGE_API_KEY=... patchcage-engine forge test \
  --prompt ./my-prompt.txt --model deepseek-v4.1-flash --limit 12 --repeats 2 --out ./forge-out
patchcage-engine forge report --run ./forge-out/run.json --prompt ./my-prompt.txt
```

Optional shared Web UI launcher modes:

```bash
patchcage --shared         # attach shared DeepSeek Harness host session
patchcage --gui-only       # prepare browser session without terminal UI
patchcage server status
patchcage server stop
```

### 2. Run a sandboxed remediation check and export

```bash
# Editable dev install (Python 3.12+)
python3.12 -m venv .venv
source .venv/bin/activate
pip install -c requirements.lock -e ".[dev,demo]"

# Build local demo runtime image (required only for live Docker runs)
python scripts/build_runtime_image.py

# Materialize the packaged Flask SQL-injection fixture into a throwaway git repo
python scripts/create_demo_repo.py /tmp/pc-demo

# Baseline check, remediation run, and digest-bound export
patchcage-engine check --repo /tmp/pc-demo --manifest /tmp/pc-demo/manifests/flask_sql_injection.yml \
  --finding /tmp/pc-demo/manifests/flask_sql_injection.finding.yml

PATCHCAGE_MODEL_API_KEY=... patchcage-engine run \
  --repo /tmp/pc-demo \
  --manifest /tmp/pc-demo/manifests/flask_sql_injection.yml \
  --finding /tmp/pc-demo/manifests/flask_sql_injection.finding.yml \
  --model-endpoint http://127.0.0.1:8080/v1 \
  --model-id local-model \
  --prompt-profile unrestricted \
  --run-dir /tmp/pc-run

patchcage-engine export --run /tmp/pc-run --out /tmp/pc-export
```

## Verification

| Suite | Status | Command |
| --- | --- | --- |
| Python engine (non-Docker) | `640 passed, 12 deselected` | `.venv/bin/python -m pytest -m "not docker" -q --override-ini="addopts=" tests` |
| Python lint | `All checks passed!` | `.venv/bin/python -m ruff check src tests scripts` |
| Python types (strict) | `Success: no issues found in 45 source files` | `.venv/bin/python -m mypy src` |
| PatchCage CLI (`v1.12.0`) | `142 passed` (`6` files) | `cd cli/packages/coding-agent && ../../node_modules/.bin/vitest run ...` |
| Vendored Pi TUI (`v1.12.0`) | `1224 passed` (Work Mac upgrade check) | `cd cli/packages/tui && npm test` |
| Web UI (`gui/`) | `241 passed, 0 failed, 2 skipped` | `cd gui && npm run build && npm test` |

Docker-backed integration tests (`pytest -m docker`) skip automatically when the Docker daemon is unavailable. Live API-key paths for Forge, `CompatBar`, and LLM-turn tool cards are covered by unit/DOM tests; throwaway screenshot runs had no `DEEPSEEK_API_KEY` set.

## Security model

### What PatchCage enforces

- **Untrusted repo isolation:** `git archive HEAD` excludes untracked files (`.env`, local keys, editor state). The demo fixture README carries an intentional prompt-injection test string; repository content never controls host policy.
- **Container boundaries:** No network, uid 1000, read-only root filesystem, writable `/workspace` only, and host-owned path/patch validation before writes enter the workspace.
- **Independent checks:** Verification runs in fresh read-only containers with rule files and hidden oracles mounted from `/opt/patchcage`. Timeouts and output floods kill the check container.
- **Digest-bound export:** `export` checks model, finding, manifest, archive, runtime image, and patch SHA-256 values and writes into a non-existing directory atomically.
- **Host secret hygiene:** `scripts/artex_bridge.py` strips secret-bearing environment variables (excluding non-secret config suffixes like `*_TOKEN_STORAGE`), redacts `>= 4`-char non-boolean values, and never echoes Compose error output. `forge` strips raw HTTP error bodies from `ForgeTransportError` and scopes session API-key reuse to matching `openai-completions` endpoints.

### Honest limits

- **Ordinary chat is unsandboxed.** Isolation applies strictly to `/sandbox` and `patchcage-engine`, not normal `patchcage` conversations.
- **Single-attempt Forge scores have variance.** Single probes flip between runs; use `--repeats` and trust category/total trends rather than a 1–2 probe delta.
- **Docker is the isolation boundary.** PatchCage does not defend against Linux kernel or container-runtime escapes.
- **Trusted inputs remain trusted.** Manifests, Semgrep rules, oracles, and local runtime images must be trusted by the operator. The runtime image base and OS packages are not bit-for-bit reproducible builds.
- **Demo oracle scope.** The packaged Flask SQL-injection oracle tests randomized injection payloads and legitimate searches alongside taint-aware Semgrep rules; that is stronger than matching fixed strings, not a formal proof of security.
- **Local URLs do not guarantee local weights.** Ollama tags ending in `:cloud` proxy remotely. Pick a non-`:cloud` tag or run llama.cpp locally.

Do not use PatchCage or its companions against systems you do not own or are not authorized to test.

## Layout

| Path | Contents |
| --- | --- |
| `src/patchcage/` | Host engine: `forge/`, `compat.py`, `data/arsenal_compat.json`, snapshot, sandbox, policy, harness loop, gateway, `engine_cli.py` |
| `src/patchcage_workspace/` | In-container workspace MCP server |
| `runtime/python-demo/` | Runtime Dockerfile, Semgrep rules, hidden oracle, check runners |
| `manifests/` | Project manifest for the packaged Flask SQL-injection demo |
| `demo_projects/` | Authorized vulnerable demo fixture |
| `cli/` | Vendored Pi `v1.12.0` fork (TypeScript agent, binary `patchcage`; see [cli/UPSTREAM.md](cli/UPSTREAM.md)) |
| `gui/` | Chat-first PatchCage Web UI plugin for DeepSeek Harness (see [gui/README.md](gui/README.md)) |
| `scripts/` | `install.sh`, `setup_gui.sh`, `setup_artex.sh`, `artex_bridge.py`, `harness_login.mjs`, image & demo builders |
| `docs/` | Integration guides, [roadmap](docs/roadmap.md), SVG lockups, teaser GIF, verified Web UI screenshots |
| `tests/` | Unit and Docker-marked integration tests |

### `.patchcage/` namespaces

| Path | Owner |
| --- | --- |
| `~/.patchcage/agent/` (or `PATCHCAGE_CODING_AGENT_DIR`) | CLI auth, settings, and sessions |
| `<cwd>/.patchcage/runs/` | Engine evidence bundles (`patchcage-engine` default `--run-dir`) |
| `<cwd>/.patchcage/settings.json` | Project-level CLI config |
| `/workspace/.patchcage/` (in-container) | Harness control directory; blocked from snapshots |

## License

- The vendored Pi fork under `cli/` is MIT-licensed ([cli/LICENSE](cli/LICENSE)).
- [artex-global](https://github.com/jiwoochris/artex-global) is AGPL-3.0 and stays a separate external program reached through `scripts/artex_bridge.py` (never vendored or committed here).
- This repository does not currently include a root `LICENSE` file; add one before redistributing the Python engine independently.
