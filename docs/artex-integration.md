# ARTEX integration

[artex-global](https://github.com/jiwoochris/artex-global) is open source under
GNU AGPLv3. Its source stays in a separate checkout, normally `../artex-global`.
PatchCage uses its REST API and a local bridge.

```bash
bash scripts/setup_artex.sh   # configuration/images; never starts the stack
python scripts/artex_bridge.py status
python scripts/artex_bridge.py start
python scripts/artex_bridge.py auth-status
```

Normal `patchcage` launch opens shared chat without checking or starting ARTEX.
Docker is not required for chat. `--no-gui` selects the separate legacy Pi path.
The browser switch loads the original ARTEX GUI only when selected. Opening it
does not start services. Later switches preserve both interfaces; Retry refreshes
the address and reloads ARTEX. Host shutdown leaves ARTEX running.

Selecting ARTEX signs its browser in with the saved local credentials when both
interfaces use the same loopback hostname and scheme. The owner-authenticated
Host route sets ARTEX's native session cookie. ARTEX then updates its local
storage from that cookie. No password or session token enters a URL, model tool,
or chat history. Failed sign-in leaves a Retry message; it never starts services
or creates a task. Other hostnames keep ARTEX's normal login screen.

This needs the updated PatchCage Host and ARTEX frontend. Editing source does not
update the frontend embedded in an already running ARTEX binary.

GUI Start and Create Task reuse a reachable API. If it is unavailable, they
start managed Compose at most once, then wait within one startup time budget.
The default budget is four minutes, including readiness calls and polling.
Start needs API reachability; creation also needs admin, authentication, and LLM
configuration. Read-only status and monitoring never start services.

The GUI ARTEX controls and TUI `/artex` expose the same operations. Status reports
the GUI URL, API readiness and required container states. Initialize admin
and LLM settings in the ARTEX GUI, normally `http://127.0.0.1:8787`.

Location: `--compose-dir`, then `ARTEX_DIR`, then sibling checkout. Invalid
explicit locations fail. Global options precede actions: `--compose-command
"docker compose"`, `--docker-config DIR`. Setup prints the detected executable
and required configuration prefix.

Readiness metadata includes `managed_local`. It is true only for a fully resolved
Compose deployment with a published API port and no `ARTEX_URL` override.
Process, Compose service, and `.env` overrides are unmanaged, even on loopback.
An unavailable unmanaged API never triggers local startup. API operations still
require the local Compose checkout; standalone remote operation is not supported.

The browser address uses `PATCHCAGE_ARTEX_URL`, then the latest validated bridge
URL, then `ARTEX_URL`, then `http://127.0.0.1:8787/`. Browser overrides do not
select a deployment to start. Invalid URLs affect ARTEX use only; chat still opens.

```bash
python scripts/artex_bridge.py task-list
python scripts/artex_bridge.py task-get --task-id 7
python scripts/artex_bridge.py findings-api --task-id 7
python scripts/artex_bridge.py task-control --task-id 7 --action pause
python scripts/artex_bridge.py task-create --description 'Target and scope' --goal 'Task goal'
```

Creating a task starts exploration. Timed-out creation is never retried.
Credentials come from `ARTEX_API_TOKEN` or `ARTEX_ADMIN_PASSWORD` in the
environment or Compose `.env`. They never appear in output. Errors return
`{ok:false,error}` and exit 1. Public status needs no credentials.

## Delegate from chat

Both chat interfaces expose ARTEX as native model tools over the authenticated
bridge. No separate MCP server is needed. The model can recommend ARTEX for
autonomous security investigations, reconnaissance, and multi-step web testing,
even when the request does not name ARTEX. Focused reverse engineering still
uses REA; ordinary edits stay in PatchCage.

`artex_task_create` shows **Use ARTEX for this**, with the proposed task and goal.
Choose **Yes** to start autonomous work. No, dismissal, or unavailable question
controls create nothing. This choice is separate from general tool permissions.
The task uses ARTEX's configured model and tools.

After Yes, shared chat admits a native job before any bridge work. The job starts
managed ARTEX if needed, checks authentication and model readiness, creates one
task, and returns its task ID and original-GUI link. `artex_task_watch` follows
the same task and returns its lifecycle, findings, and bounded task results.
The TUI model continues watching running tasks and summarizes completed results.
In the GUI, a native background job monitors the task and delivers completion
to its owning chat. Use `job_output` for progress and results; switching to
the original ARTEX interface leaves the job running.
The workspace Create Task button is a separate explicit request. It uses the
same readiness path but returns the result directly, without a second question
or background job. A readiness failure creates nothing. Uncertain creation is
never retried automatically.
Failed, timed-out, paused, and blocked-model states remain visible. A running
task is never reported as complete merely because creation succeeded.

```bash
python scripts/artex_bridge.py task-watch --task-id 7 --wait-seconds 10
# TUI equivalent:
# /artex task-watch --task-id 7 --wait-seconds 10
```

Recovery callers can pin the saved deployment address with
`task-watch --task-id 7 --expected-api-url http://127.0.0.1:8787`.
The bridge validates the expected and configured API base URLs with the same
rules. It removes trailing slashes and preserves the base path. Invalid URLs
or a mismatch fail before any authentication or task HTTP request.
Without this optional argument, the bounded one-shot watch keeps its existing
behavior. The address guard cannot detect a database replacement at the same URL.

Each watch waits at most 60 seconds. Responses identify partial or paginated
results. Cancelling the TUI tool or GUI job stops monitoring; the ARTEX task can
continue. Use
`artex_task_control` or the original GUI to pause it. If creation has an unknown
outcome, check the task list before retrying to avoid duplicate work.

## Finding handoff

ARTEX findings describe endpoints. Supply a source mapping and a trusted
verification manifest. The bridge does not invent a security oracle.

```bash
python scripts/artex_bridge.py export --finding-id 7 \
  --repo /path/to/repo --file-path src/login.py \
  --manifest /path/to/project-manifest.yml
```

The manifest defines runtime image, allowed paths, scanner and security oracle.
Export validates the Finding and writes `manifests/artex-7.finding.yml` as UTF-8
JSON, accepted by both consumers. It copies the supplied manifest to the matching
sibling when safe. Conflicting files remain unchanged. `sandbox_ready` reports
sibling readiness; `next_argv` supports an explicit manifest. Digests accompany
both artifacts. Verification leads to automatic digest-bound patch export in
GUI/TUI. Source changes and ARTEX finding status are never applied automatically.
Each project still needs a suitable runtime image and verification manifest.

## Distribution license

AGPLv3 permits use, modification and distribution under its terms. Sections
4–6 cover notices and corresponding source when conveying copies. Section 13
adds source-offer duties for remote users of modified network versions.
Subprocess boundaries alone do not guarantee independent aggregation. Assess
the shipped integration and preserve required notices and source access.
