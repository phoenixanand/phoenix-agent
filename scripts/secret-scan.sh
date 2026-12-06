#!/usr/bin/env bash
# Secret scan. Used by the pre-commit hook and by scripts/ci.sh.
set -eu
cd "$(dirname "$0")/.."
exec bun run ./scripts/secret-scan.ts
