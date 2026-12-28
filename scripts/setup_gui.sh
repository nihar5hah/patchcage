#!/usr/bin/env bash
# Build the existing customized Harness and register the local PatchCage plugin.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HARNESS="${PATCHCAGE_DSH_ROOT:-$(dirname "$ROOT")/deepseek-harness}"
GUI="${PATCHCAGE_GUI_ROOT:-$(dirname "$ROOT")/deepseek-harness-gui}"

for command in node pnpm; do
  command -v "$command" >/dev/null || { printf 'Missing command: %s\n' "$command" >&2; exit 1; }
done
[[ -f "$HARNESS/apps/cli/src/bin.ts" && -f "$GUI/cordis.patch.yml" ]] || {
  printf 'Keep your customized deepseek-harness and deepseek-harness-gui checkouts beside PatchCage.\n' >&2
  exit 1
}
if [[ "$(uname -s)" == Darwin && -z "${SDKROOT:-}" && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export SDKROOT="$(DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun --sdk macosx --show-sdk-path)"
fi

(
  cd "$HARNESS"
  pnpm install --ignore-scripts --frozen-lockfile
  DSH_CLIENT_TITLE=PatchCage pnpm run build
)
(
  cd "$GUI"
  pnpm install --ignore-scripts --frozen-lockfile
  pnpm run build
)
node "$HARNESS/apps/cli/lib/bin.js" plugin --profile web add "$GUI"
printf 'GUI installed. Run patchcage to start both interfaces, or patchcage --gui-only.\n'
