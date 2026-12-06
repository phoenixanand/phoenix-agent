#!/usr/bin/env bash
# Full check: secret scan, lint, types, config, contract tests on every network, script and service
# tests, and a proof-data freshness check. Stops at the first failure.
#
#   bash scripts/ci.sh
#
# Needs Bun and Foundry (forge and anvil) on the PATH. Nothing here uses a key or sends a transaction.
set -euo pipefail
cd "$(dirname "$0")/.."

NETWORKS=(arc-testnet hedera-testnet local)

step() { printf '\n== %s\n' "$1"; }

step "Secret scan"
bash scripts/secret-scan.sh

step "Lint"
bunx oxlint --type-aware src scripts config packages services apps
bunx oxlint .

step "Typecheck"
bun run typecheck

step "Config tests"
bun run test:config

step "Config loads for the live networks"
# local has no token until a test node deploys one, so it is covered by the tests instead.
for n in arc-testnet hedera-testnet; do
  PHOENIX_NETWORK="$n" bun run config:check > /dev/null
  echo "ok: $n"
done

step "Build contracts"
forge build

step "Contract tests on every network"
for n in "${NETWORKS[@]}"; do
  echo "-- $n"
  # Network parameters come from config, so the same tests run with each network's units.
  ( eval "$(bun run config/export-foundry.ts "$n")" && forge test )
done

step "Script tests"
bun run test:scripts

step "Package tests (adapters, common, trust, x402)"
bun run test:packages

step "Monitor, API and paywall tests (local Anvil)"
bun run test:services

step "Proof data is up to date"
bun run proof --all --check

step "Marketplace listing description is up to date"
bun run x402:listing --check

printf '\nci: all steps passed\n'
