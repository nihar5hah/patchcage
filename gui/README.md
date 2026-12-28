<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../docs/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../docs/lockup-light.svg" />
    <img alt="PatchCage" src="../docs/lockup-light.svg" width="300" />
  </picture>
</p>

<h3 align="center">Chat-first PatchCage workbench inside DeepSeek Harness.</h3>

<p align="center">
  Keeps DeepSeek Harness's native monochrome UI, sessions, models, and plugins intact while weaving prompt profiles, live compatibility verdicts, Forge refusal tests, sandbox verification, ARTEX tasks, and REA reverse engineering directly into the chat workflow.
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#verification">Verification</a> ·
  <a href="#security-and-limits">Security &amp; limits</a> ·
  <a href="#license">License</a>
</p>

---

<p align="center">
  <img src="../docs/media/webui-chat-dark.png" alt="PatchCage Agents / Jailbreaks composer popover inside DeepSeek Harness" width="49%" />
  <img src="../docs/media/webui-workbench-dark.png" alt="Docked right-sidebar PatchCage workbench beside an active chat session in dark mode" width="49%" />
</p>
<p align="center">
  <sub><b>Left:</b> composer <code>Agents / Jailbreaks</code> popover loading profiles silently via owner-only RPC. <b>Right:</b> docked right-sidebar PatchCage tab beside live chat with zero <code>&gt;_ patchcage</code> timeline spam.</sub>
</p>

<p align="center">
  <img src="../docs/media/webui-workbench-light.png" alt="Docked right-sidebar PatchCage workbench beside an active chat session in light mode" width="84%" />
</p>
<p align="center">
  <sub>Native DeepSeek Harness light theme with the <code>PatchCage | ARTEX</code> switch docked in the left-sidebar footer above <b>More</b>.</sub>
</p>

## Features

This plugin integrates [PatchCage](https://github.com/nihar5hah/patchcage) directly into DeepSeek Harness without replacing the chat layout, provider configuration, or neutral light/dark palette.

- **Composer `Agents / Jailbreaks` selector (`conversation.input.left`):** Lazy-loads profiles silently on click, persists exact system-prompt selections per session, queries live model compatibility (`{ action: 'compat', model }`) for `CompatBar` verdicts, and exposes a quick `Test jailbreak` / `Test baseline` Forge action when a model is active.
- **Contextual dock (`conversation.input.dock`):** Renders nothing when idle. Shows a compact strip above the composer when the active profile is known to be refused on the current model or while a quick Forge test is running or complete.
- **Docked right-sidebar workbench (`conversation.session.header.utilities` + `sidebar.right.pane.tab`):** Clicking `PatchCage` in the active chat header opens `Profiles | Forge | Sandbox | ARTEX | REA` beside the live conversation (falling back to the `main` panel when the right sidebar is unavailable). Auto-loads the active tab once on mount without issuing backend calls on session switches.
- **Silent owner-only `/patchcage` RPC:** UI reads and actions route through `connection.rpc.call('/patchcage', 'invoke', ...)` instead of `commands.execute('/patchcage ...')`, eliminating noisy `>_ patchcage` rows from chat history. The `/patchcage` slash command stays registered for terminal and CLI callers.
- **Docked `PatchCage | ARTEX` switcher (`sidebar.footer.action` + `shell.overlay`):** Sits cleanly in the left-sidebar footer above **More** (with a compact icon toggle on the collapsed rail). Opening ARTEX mounts a full-width top exit bar and retains the iframe across switches without reloading or aborting active runs; closing with `Escape` restores focus.
- **Inline keyed tool cards (`tool.call.toolview`):** Renders structured `DisclosureRow` cards for `patchcage_*` and `artex_*` tool calls inside the chat stream, including parsed `Error: {...}` JSON wrappers with plain-text fallback.
- **Host-verified sandbox workflows:** **Prepare Sandbox** copies exported ARTEX finding and manifest paths without altering model settings or starting a run. **Check Sandbox** runs model-free baseline checks. **Run and export verified patch** runs remediation and exports only digest-bound artifacts. Both render a **FINAL verification summary** showing stage, attempt, expectation, host verdict (`expectation_met`), duration, and evidence paths.
- **Persistent ARTEX task monitoring:** Models can offer **Use ARTEX for this** via native confirmation questions. Accepted tasks run under native background jobs and automatically recover saved links when the owning chat reopens (never creating replacement tasks or restarting services on recovery).
- **Host-side REA integration:** Optional `@deepseek-ai/dsh-mcp-client` entry (`cordis.patch.yml`) exposes `mcp__rea__*` tools; REA startup failures leave chat usable.

## Architecture

```
DeepSeek Harness Web Client (native monochrome theme, zero overrideTokens)
├── sidebar.brand.* / conversation.hero.brand.mark  -> PatchCage shield-cage mark
├── sidebar.footer.action                           -> ArtexSidebarToggle (non-overlapping)
├── shell.overlay (portal to document.body)         -> ArtexSwitcher (top exit bar + retained iframe)
├── conversation.input.left                         -> AgentSelector + CompatBar + quick Forge
├── conversation.input.dock                         -> PatchCageDock (hidden when idle)
├── conversation.session.header.utilities           -> PatchCageHeaderAction
├── sidebar.right.pane.tab / main                   -> Workspace (Profiles | Forge | Sandbox | ARTEX | REA)
└── tool.call.toolview                              -> PatchCageToolView (patchcage_* / artex_*)
                         │
                         ▼  connection.rpc.call('/patchcage', 'invoke' | 'surface')
Host Plugins (cordis.patch.yml)
├── patchcage-browser (src/index.ts)                -> owner-only RPC, favicons, /api/patchcage/artex-login
├── patchcage-workspace (src/workspace.ts)          -> shared dispatchRequest() + /patchcage command
├── glimpse-gui-tools (src/tools.ts)                -> patchcage_* & artex_* tools + subprocess guards
└── patchcage-rea (@deepseek-ai/dsh-mcp-client)     -> optional stdio MCP bridge for `rea mcp`
```

| Module | Role |
|---|---|
| `src/index.ts` | Owner-only `/patchcage` RPC (`surface` and `invoke`), `/api/patchcage/artex-login`, branding assets, ready handoff file |
| `src/workspace.ts` | Shared backend dispatcher (`patchcageDispatchers` WeakMap on `ctx.root`) and `/patchcage` slash command |
| `src/tools.ts` | Tool registry, engine/ARTEX subprocess wrappers, credential resolution, secret redaction, monitoring recovery |
| `src/terminal.ts` | Shared terminal client (`deepseek-harness-gui/terminal`) reusing Gateway, Connection, and `SessionEventStream` |
| `src/client/index.ts` | Slot registrations, `/jailbreak`/`/profile`/`/sandbox`/`/forge`/`/artex` command UIs, silent RPC face |
| `src/client/Workspace.tsx` | `AgentSelector`, `PatchCageDock`, `PatchCageHeaderAction`, `Workspace`, `ArtexSidebarToggle`, `ArtexSwitcher` |
| `src/client/artex-surface-state.ts` | Shared `useSyncExternalStore` syncing footer toggle and `shell.overlay` portal |
| `src/client/session-dock-state.ts` | Shared per-session state for `AgentSelector`, `PatchCageDock`, and quick Forge cancellation |
| `src/client/compat.tsx` | `CompatBar` signal strip and active-model verdict matching |
| `src/client/toolviews.tsx` | Keyed `DisclosureRow` cards for `patchcage_*` and `artex_*` tool calls |

## Quick start

This package lives at `gui/` inside [PatchCage](https://github.com/nihar5hah/patchcage). Keep the `deepseek-harness` checkout alongside PatchCage. From the PatchCage repo root:

```sh
bash scripts/setup_gui.sh
patchcage --shared        # attach terminal + browser to one shared host session
patchcage --gui-only      # start/prepare the browser workbench alone
patchcage server status   # inspect the saved shared host
patchcage server stop     # stop the saved shared host (leaves unrelated servers & ARTEX running)
```

Bare `patchcage` launches the full standalone Pi `v1.12.0` CLI; `--shared` / `--attach` / `--gui-only` opt into the shared Harness host.

To build and test this package directly:

```sh
npm run build
npm test
```

### Slash commands & environment variables

- **Slash commands:** `/jailbreak` and `/profile` open the fuzzy profile picker via silent RPC. `/sandbox`, `/forge`, and `/artex` open the corresponding mode in the right-sidebar tab. `/patchcage-prompt list|select REF|clear|status` manages host prompt state in the terminal client.
- **`PATCHCAGE_ARTEX_URL`:** Overrides the ARTEX browser URL (otherwise uses the latest validated bridge URL, then `ARTEX_URL`, then `http://127.0.0.1:8787/`). An `ARTEX_URL` override is treated as unmanaged and never triggers local startup.
- **`PATCHCAGE_GUI_PORT`:** Selects the web port (default `0` picks a free loopback port).
- **`PATCHCAGE_ROOT` / `PATCHCAGE_ENGINE`:** Locate the PatchCage workspace root and `patchcage-engine` executable.
- **`PATCHCAGE_REA_COMMAND` / `REA_COMMAND`:** Command for optional REA MCP startup (defaults to `rea`).

## Verification

| Check | Result |
|---|---|
| `npm run build` | `lib/client.js 175.42 kB` (gzip `31.62 kB`), TypeScript host + client clean |
| `npm test` | `243` tests — `241` pass, `0` fail, `2` skipped (`tests/tools.test.ts`, `tests/prompt-state.test.ts`, `tests/prompts.test.ts`, `tests/client.test.mjs`, `tests/browser-server.test.mjs`, `tests/terminal.test.mjs`) |
| Real isolated DSH browser smoke (`DSH_HOME=<tmp>`, `--profile web --port 0 --no-open`) | `0` console/page errors, `0` `patchcage ·` chat spam rows, `0` floating idle switches, all 6 real profiles loaded silently in composer popover, right-sidebar tab, and main panel |

The 2 skipped tests require downstream core cataloging of the required prompt event in native JSONL.

## Security and limits

- **Owner-only admission:** Both `/patchcage` RPC (`surface` and `invoke`) and `/api/patchcage/artex-login` reject non-owner principals before reading configuration or calling the bridge. `invoke` validates allowed keys, object shape, `sessionId` length/control characters, and abort signals.
- **Credentials & secrets:** The ARTEX login cookie is issued only for matching admitted loopback `Host` and protocol (`SameSite=Strict`, `cache-control: no-store`, never in URLs or RPC payloads). Subprocess calls scrub unrelated ambient credentials and redact echoed values.
- **Sandbox model support:** Sandbox remediation resolves credentials from the selected API-key provider using Chat Completions only. OAuth and other protocols fail before spawning a child. Docker is required for managed ARTEX startup and sandbox runs (ordinary chat does not require Docker).
- **ARTEX recovery limits:** Recovery checks the saved API address before task calls, never starts services, and never retries task creation automatically. A crash before a task ID is saved leaves an uncertain outcome that must be adopted manually; an API-address guard cannot detect a replaced database at the same URL.
- **Preview test boundary:** The isolated headless DSH run had no live `DEEPSEEK_API_KEY`, so live `compat` badges, `Test jailbreak` execution, and LLM-turn `PatchCageToolView` rendering are verified by DOM/unit tests rather than against a live provider.
- **Single-host scope:** The plugin does not apply patches to target repositories automatically; exported patches remain separate digest-bound artifacts.

## License

This plugin and DeepSeek Harness use the MIT License. ARTEX is a separate AGPLv3 project; preserve its applicable notices and corresponding-source obligations.
