# PatchCage terminal and browser

The default terminal and browser attach to one Harness host and one session ID.
Harness owns the agent, tools, questions, jobs, model, prompt, and saved history.
The terminal uses Pi's full-screen editor and selectors. The browser keeps the
Harness GUI and full ARTEX switch. The shared terminal does not run a Pi agent.

Keep your customized `deepseek-harness` checkout beside PatchCage; the PatchCage
GUI plugin lives in `gui/` inside this repository. Chat opens
without checking or starting ARTEX and does not need Docker. Managed ARTEX startup
and sandbox runs need Docker. Setup preserves existing profiles and plugins.

```sh
bash scripts/setup_gui.sh  # build/register; does not start servers
patchcage                 # start or reuse the shared host, attach a new session
patchcage --continue      # newest unarchived session matching this directory
patchcage --session ID    # attach an exact saved Harness session
patchcage --fork ID       # fork on the host, then attach the new session
patchcage --gui-only      # prepare the browser session without terminal input
patchcage server status   # report the saved host's public URL and PID
patchcage server stop     # explicitly stop only the saved authenticated host
patchcage --legacy        # independent Pi terminal and old Pi histories
```

`--no-gui` aliases `--legacy`. Print, JSON, RPC, informational commands, and
Pi extension management keep their existing Pi paths. Pi-specific options and
`@file` input require `--legacy`. Shared mode accepts `--name`, `--provider`,
`--model PROVIDER/ID`, and `--thinking`. Shared IDs are exact, not Pi paths or
partial UUIDs. Use `/sessions` then `/resume ID` for selection in the terminal.
Restore archived sessions in the browser before resuming them in the terminal.
No model flag is needed to open the TUI. Use `/model` to select a configured
Harness model inside it. Check Sandbox also needs no model; repair needs one.
Piped input keeps the plain terminal interface.

On the first browser visit, open the owner-private HTML shortcut named at
startup as **Browser sign-in (first visit)**. It exchanges the host token for
the native browser cookie. **Browser (after sign-in)** then works in that browser.
Both links select the prepared session.
Use `/browser` to show the links again inside the TUI. After switching chats,
its clean browser link selects the current chat. The first-visit shortcut signs
in and opens the initial chat; then use the clean link for your current chat.
The token stays in private state and IPC, outside argv and terminal output.
No Mac app opens. Private launch logs and shortcuts remain in temporary folders.

The launcher records its host in `~/.patchcage/agent/shared-host.json`, or
`PATCHCAGE_SHARED_HOST_FILE`. Concurrent launches share a kernel lock. Terminal
quit, EOF, and Ctrl-C disconnect that view only. Closing the browser also leaves
work running. A failed send has an uncertain outcome; reconnect and inspect it
before submitting again. ARTEX services remain running after explicit host stop.

| Task | Shared terminal | Browser |
| --- | --- | --- |
| History, new, resume, fork | `/sessions`, `/new`, `/resume ID`, `/fork` | Native sessions |
| Model selection | `/model` picker, `/models`, `/model PROVIDER MODEL [EFFORT]` | Native model picker |
| Prompt selection | `/patchcage-prompt list`, `select REF`, `clear`, `status` | Prompt profiles |
| Tools and remediation | Ask the model; `/commands` lists host commands | Chat or Sandbox panel |
| Sandbox checks and repair | `/sandbox`, `/sandbox check`, `/sandbox run`; then enter paths | Sandbox panel |
| ARTEX stack and lists | `/artex` menu, or `/artex status`, `start`, `stop`, `task-list`, `list` | ARTEX panel |
| ARTEX suggestion | Shared native Yes/No question | Same question and native job |
| Jobs | `/jobs`, `/job ID`, `/kill ID` | Native jobs |
| Interrupt agent | `/cancel` | Native stop |
| Browser links | `/browser` | — |
| Disconnect view | `/quit` | Close the tab |

Sandbox and ARTEX actions run only when requested. Opening the TUI starts neither.
During a Sandbox form or command, `/cancel` cancels that operation. After
submission, inspect the result before retrying because work may already have run.
Escape cancels a selector. The footer shows configured editor keys.

Harness automatically saves accepted messages and events in its native session
storage. Model and exact prompt selection belong to that session. Prompt
selection stores the exact UTF-8 text and SHA-256. Clear also persists. Cold
resume restores selection before the agent accepts work. Existing Pi and
Harness histories stay in their original storage; no transcript conversion runs.

Client reconnect repairs history gaps and restores active output. A host restart
marks interrupted execution through native recovery. Local jobs do not recover
their producers after restart. ARTEX can keep working remotely; use the saved
task ID with `artex_task_watch`, without creating another task.

For suitable autonomous security work, chat can suggest **Use ARTEX for this**.
Yes admits a native job, starts managed ARTEX if needed, checks readiness and
authentication, and creates one task. No starts
nothing. Progress, findings, and bounded results return to the same conversation.
The original ARTEX GUI shows the same task. Switching surfaces preserves both
interfaces and monitoring. Cancelling monitoring does not cancel the remote task.
See [the handoff flow](artex-integration.md#delegate-from-chat).

The ARTEX iframe loads on first selection. Opening it never starts services.
Explicit Start and manual Create Task share the readiness path. Manual creation
returns directly, without another question or monitoring job. Read-only controls
never start services. Retry refreshes the browser address and reloads ARTEX;
ordinary switches retain the iframe when its address is unchanged.

The browser address uses `PATCHCAGE_ARTEX_URL`, then the latest validated bridge
URL, then `ARTEX_URL`, then `http://127.0.0.1:8787/`. An `ARTEX_URL` override is
unmanaged, including loopback. An unavailable override never starts local Compose.
Bad ARTEX configuration leaves chat usable. API operations still need the local
ARTEX checkout and configuration.

Sandbox remediation requires a manifest, finding, local runtime image, Docker,
and an OpenAI Chat Completions provider. Credentials resolve on the host. OAuth
and other sandbox protocols fail explicitly. Verified runs automatically export
the SHA-bound patch and evidence; export never applies source changes. Native
REA MCP tools remain available for reverse engineering.

Launcher overrides: `PATCHCAGE_ROOT`, `PATCHCAGE_DSH_ROOT`, `PATCHCAGE_GUI_ROOT`,
`PATCHCAGE_GUI_PORT` (0–65535; default 0 chooses a free loopback port).
Tool overrides: `PATCHCAGE_ENGINE`, `PATCHCAGE_PYTHON`, `PATCHCAGE_ARTEX_BRIDGE`
(or `ARTEX_BRIDGE`), `ARTEX_DIR`, `ARTEX_COMPOSE_COMMAND`,
`PATCHCAGE_DOCKER_CONFIG`, `PATCHCAGE_REA_COMMAND` (or `REA_COMMAND`).

Harness and this GUI use MIT licenses. ARTEX uses AGPLv3. Preserve applicable
notices and corresponding-source obligations.
