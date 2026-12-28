#!/usr/bin/env bash
# Install the ARTEX (artex-global) stack as an optional PatchCage companion.
# Idempotent: safe to re-run. Leaves the stack STOPPED — installed, not running.
#
# Usage: bash scripts/setup_artex.sh [target-dir]   (default: ../artex-global)
#
# Licensing: ARTEX is AGPL-3.0 and is kept a separate program. This script
# clones upstream; nothing is vendored into the PatchCage repository.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${1:-"$SCRIPT_DIR/../../artex-global"}"
REPO_URL="https://github.com/jiwoochris/artex-global.git"

say() { printf 'setup_artex: %s\n' "$1"; }

command -v git >/dev/null || { say "git is required"; exit 1; }
if [ -n "${PATCHCAGE_DOCKER_CONFIG:-}" ]; then
  DOCKER_CONFIG="$PATCHCAGE_DOCKER_CONFIG"
fi
if [ -n "${DOCKER_CONFIG:-}" ]; then
  case "$DOCKER_CONFIG" in
    /*) ;;
    *) DOCKER_CONFIG="$PWD/$DOCKER_CONFIG" ;;
  esac
  export DOCKER_CONFIG
fi

# compose command: plugin form first, standalone second
if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null; then
  COMPOSE=(docker-compose)
else
  say "neither 'docker compose' nor 'docker-compose' is available; images not pulled"
  COMPOSE=()
fi

if [ ! -e "$TARGET_DIR/.git" ]; then
  say "cloning artex-global into $TARGET_DIR"
  git clone --depth 1 "$REPO_URL" "$TARGET_DIR"
else
  say "existing checkout at $TARGET_DIR (left as-is)"
fi

cd "$TARGET_DIR"
TARGET_DIR="$(pwd -P)"
[ -f docker-compose.yml ] || { say "docker-compose.yml is missing in $TARGET_DIR"; exit 1; }

ENV_TEMP=""
trap 'if [ -n "$ENV_TEMP" ]; then rm -f -- "$ENV_TEMP"; fi' EXIT
if [ ! -e .env ] && [ ! -L .env ]; then
  say "writing .env with a generated POSTGRES_PASSWORD (LLM keys can be set later in the UI)"
  GENERATED_PASSWORD="$(LC_ALL=C od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
  [ "${#GENERATED_PASSWORD}" -eq 64 ] || { say "password generation failed"; exit 1; }
  ENV_TEMP="$(umask 077; mktemp .env.patchcage.XXXXXX)"
  sed -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=${GENERATED_PASSWORD}/" \
      -e "s/^ARTEX_LANG=.*/ARTEX_LANG=en/" \
      .env.example > "$ENV_TEMP"
  # Publish without replacing an .env created by another setup process.
  if ! ln "$ENV_TEMP" .env; then
    say ".env appeared during setup (left as-is)"
  fi
else
  say ".env already exists (left as-is)"
fi

if [ ${#COMPOSE[@]} -gt 0 ]; then
  say "pulling images (stack stays stopped)"
  "${COMPOSE[@]}" pull
  say "images pulled"
else
  say "pull skipped — install Docker Compose, then re-run this script"
fi

say "done. to run ARTEX later:"
if [ ${#COMPOSE[@]} -gt 0 ]; then
  printf -v COMPOSE_HINT '%q ' "${COMPOSE[@]}"
  CONFIG_HINT=""
  if [ -n "${DOCKER_CONFIG:-}" ]; then
    printf -v CONFIG_HINT 'DOCKER_CONFIG=%q ' "$DOCKER_CONFIG"
  fi
  printf -v TARGET_HINT '%q' "$TARGET_DIR"
  say "  cd $TARGET_HINT && $CONFIG_HINT${COMPOSE_HINT}up -d    # UI at http://127.0.0.1:8787"
  say "  cd $TARGET_HINT && $CONFIG_HINT${COMPOSE_HINT}stop     # preserve containers and volumes"
fi
