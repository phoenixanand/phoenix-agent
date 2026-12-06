#!/usr/bin/env bash
# Installs a pre-commit hook that runs the secret scan before every commit.
#
#   bash scripts/install-hooks.sh
set -eu
cd "$(dirname "$0")/.."

if ! git rev-parse --is-inside-work-tree > /dev/null 2>&1; then
  echo "hooks: this folder is not a git repository, so there is nothing to install into." >&2
  exit 1
fi
hooks_dir="$(git rev-parse --git-path hooks)"

hook="$hooks_dir/pre-commit"
marker="# phoenix-secret-scan"

if [ -f "$hook" ] && ! grep -q "$marker" "$hook"; then
  echo "hooks: $hook already exists and is not ours. Add this line to it yourself:" >&2
  echo "  bash scripts/secret-scan.sh" >&2
  exit 1
fi

mkdir -p "$hooks_dir"
cat > "$hook" <<'HOOK'
#!/usr/bin/env bash
# phoenix-secret-scan
root="$(git rev-parse --show-toplevel)"
exec bash "$root/scripts/secret-scan.sh"
HOOK
chmod +x "$hook"
echo "hooks: pre-commit secret scan installed at $hook"
