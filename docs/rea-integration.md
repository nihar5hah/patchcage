# REA integration

[Reverse Engineer Anything](https://github.com/morluto/rea) is a separate,
MIT-licensed project. Install `rea-agents` so `rea mcp` is on PATH.

PatchCage uses the actual MCP server in normal agent mode. The TUI exposes
`rea_list_tools` and `rea_call_tool`: live names, descriptions, full schemas,
pagination and native call results. Its process starts lazily and closes on
session shutdown. The GUI uses native `dsh-mcp-client`, publishing `mcp__rea__*`.

`PATCHCAGE_REA_COMMAND`, then `REA_COMMAND`, overrides the executable. Unrelated
provider and ARTEX credentials are scrubbed. Routing guidance directs reverse
engineering requests to REA first. The GUI's Reverse engineering tab sends the
task to normal chat with native tools. REA readiness reports identify missing
toolchain prerequisites.

The `reverse-engineer` profile also carries its method: readiness, artifact
inspection, code references, unknowns and evidence-backed conclusions. Selection
replaces ordinary chat's prompt. Engine sandbox composition remains `prepend`.

REA runs on the host. Docker remediation has a separate restricted tool catalog.
This integration does not install REA into that image. Binary remediation needs
a suitable image, manifest and security oracle.
