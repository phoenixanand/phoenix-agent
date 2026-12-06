# Phoenix

A spending vault and trust layer for AI agents. The agent can only pay inside limits you set on the contract, and you or a guardian key can freeze it at any time. It runs on **Arc testnet (USDC)** and **Hedera testnet (HBAR)** from one codebase, and the dashboard has a switch between the two.

## Status

Steps 1 to 12 of 12 are done: repository scaffold, network config, the vault contracts, the payment adapters, live deployments on Arc and Hedera testnets, the monitor and API services, the dashboard, proof data and CI, agent identity checks, and reputation scores with a check in front of every payment, owner approvals for payments above the limit or flagged by the check, and x402 payments, both paying other APIs and selling a paid agent trust-check: through Circle Gateway on Arc testnet (step 11) and in HBAR on Hedera testnet (step 12, waiting for review). See `docs/deployments.md`. See `docs/contracts.md` for how the vault behaves, `docs/adapters.md` for the adapters, `docs/monitor.md` and `docs/api.md` for the services, `docs/identity.md` for agent identity, `docs/reputation.md` and `docs/scoring-method.md` for payment checks, `docs/approvals.md` for owner approvals, `docs/x402.md` for paid APIs.

## Tech stack

- TypeScript, Bun workspaces
- Solidity 0.8.28 with Foundry (`contracts/`)
- viem for chain access
- React and Tailwind for the dashboard (later step)

## Layout

- `config/` one file per network (`arc-testnet.ts`, `hedera-testnet.ts`, `local.ts`) plus the loader. All chain values live here.
- `contracts/` Solidity contracts and tests
- `packages/adapters/` payment adapters
- `packages/trust/` agent identity and reputation: reads the ERC-8004 registries, checks wallets, scores agents, and loads registration files safely
- `services/monitor/` event watcher, alerts, freeze endpoint
- `services/api/` dashboard and payment API
- `apps/dashboard/` web dashboard: vault balance, spending limits, payment history, and a freeze button for the owner or guardian wallet. It reads everything from `services/api` through the dev server's `/api` proxy.
- `docs/` verified-values list and per-service notes

## Development

Prerequisites: Bun and Foundry.

```bash
bun install
PHOENIX_NETWORK=arc-testnet bun run config:check   # print the active network
bun run test:config                                # config tests
forge build && bun run test:adapters               # adapter tests (needs Foundry and Anvil)
bun run test:services                              # monitor and API tests (needs Foundry, Anvil and forge build)
bun run monitor                                    # alerts and freeze endpoint (needs a deployed vault)
bun run api                                        # Arc testnet API on port 8788 (needs a deployed vault)
bun run api:hedera                                 # Hedera testnet API on port 8790 (a second process, its own vault and state)
bun run paywall                                    # the paid agent trust-check on Arc testnet (port 8789, start the API first)
bun run paywall:hedera                             # the paid agent trust-check on Hedera testnet (port 8791, start the Hedera API first)
bun run dev                                        # dashboard on port 5173. Start either or both APIs first; the header switches between Arc and Hedera testnet
bun run check                                      # lint and typecheck
bun run deploy --network arc-testnet --dry-run     # deploy a vault (needs DEPLOYER_PRIVATE_KEY in .env)
bun run smoke --network arc-testnet                # live check of a deployed vault
# vault tests, once per network (set from config):
eval "$(bun run config/export-foundry.ts arc-testnet)" && forge test
eval "$(bun run config/export-foundry.ts hedera-testnet)" && forge test
```

### Environment variables

- `PHOENIX_NETWORK` active network: `arc-testnet`, `hedera-testnet` or `local`. Required. Unset or unknown values are refused.
- `PHOENIX_RPC_URL` optional private RPC URL for the active network.
- `PHOENIX_STABLECOIN_ADDRESS` optional, local network only: address of the test token on your Anvil node.
- `DEPLOYER_PRIVATE_KEY` the owner key used by `bun run deploy`. Use a testnet-only key.
- `PHOENIX_API_URL` optional, dashboard dev server only: where the Arc testnet `/api` proxy sends requests. Defaults to `http://127.0.0.1:8788`.
- `PHOENIX_API_URL_HEDERA` optional, dashboard dev server only: where the Hedera testnet `/hedera-api` proxy sends requests. Defaults to `http://127.0.0.1:8790`.
- `PHOENIX_AGENT_ID` optional: the agent id registered for this vault's operator, so the dashboard checks it on load.
- `IPFS_GATEWAY_URL` optional: https gateway ending in `/ipfs/` for loading agent registration files.
- `TRUST_REQUIRE_AGENT` optional: `true` refuses payments that name no registered agent.
- `TRUST_FEEDBACK_CLIENTS` optional: comma-separated reviewer addresses; when set, only they count toward scores.
- `TRUST_FEEDBACK_TAGS` optional: extra feedback tags to read, like `payment_reliability:percent`.
- `APPROVAL_TTL_MINUTES` optional: how long a payment waits for the owner's decision (default 30).
- `APPROVAL_MAX_PENDING` optional: how many can wait at once (default 10).
- `API_APPROVALS_FILE` optional: where waiting payments are saved.
- `X402_MAX_PER_CALL`, `X402_SESSION_BUDGET`, `X402_MAX_DEPOSIT` optional: limits for paying other APIs, in the network's asset (defaults 0.05, 1 and 5 USDC on Arc; 0.5 and 5 HBAR on Hedera).
- `X402_HEDERA_RESERVE` optional: HBAR the Hedera buyer account never spends, kept for its own fees (default 1).
- `X402_ALLOW_UNKNOWN_SELLERS` optional: `true` lets the agent pay a seller with no agent id (default `false`).
- `PAYWALL_PRICE`, `PAYWALL_PAY_TO`, `PAYWALL_PORT`, `PAYWALL_HOST`, `PAYWALL_API_URL`, `PAYWALL_URL`, `PAYWALL_FACILITATOR_URL`, `PAYWALL_SALES_FILE` optional: the paid trust-check (defaults: 0.01 USDC on Arc or 0.1 HBAR on Hedera, paid to the vault owner, `127.0.0.1:8789`).
- `OPERATOR_PRIVATE_KEY`, `GUARDIAN_PRIVATE_KEY` generated by `bun run deploy` the first time and saved to `.env`.

Copy `.env.example` to `.env` and never commit `.env`.

## Networks

Arc testnet (USDC) and Hedera testnet (HBAR). Testnet only. See `docs/unverified-values.md` for which values are verified and which still need a check.

## Proof

Each live vault has a proof file with its address, roles, limits, deployment transaction and the result of a live check (payments inside the limits go through; payments over the ceiling, to an unlisted payee, in an unknown category or while frozen are refused; the guardian can freeze and the owner can unfreeze). Every transaction links to the explorer.

- `docs/proof/arc-testnet.json`
- `docs/proof/hedera-testnet.json`

Refresh them with `bun run proof --all --live`. That also reads each vault from the chain and stops if it disagrees with the deployment record.

## Design decisions

- **The limits live in the contract, not in a server.** The agent's key can only ask the vault to pay. Per-payment, hourly, daily and per-category caps, the payee allowlist, the session end and the freeze switch are all enforced onchain, so a stolen agent key cannot spend past them.
- **Three keys, three jobs.** The owner key changes settings and is only used from your own shell. The operator key (the agent) lives only in the API. The guardian key can only freeze and lives only in the monitor. No service holds the owner key: payments that need the owner are decided by signing in the owner's own wallet, and the server only checks that signature.
- **Blocked payments fail loudly.** A payment the vault would refuse is checked first by the API, logged with the reason and reported to the monitor. If that check cannot run, nothing is sent.
- **Fixed windows.** A window starts at the first payment after the previous one ended: one hour for the hourly cap, 24 hours for the daily and category caps.
- **Same code on both networks.** Arc pays in USDC. Hedera pays in HBAR, counted in tinybar, and amounts that do not fit a whole tinybar are refused instead of rounded. All chain values live in `config/`.
- **No guessing.** A value that has not been verified is left empty and kept out of every code path. A missing or unknown network stops the program.
- **The monitor never acts twice.** Each alert is sent once, even after a restart or when blocks are read again.

## Limitations

- **No owner transfer in this version.** To move ownership, deploy a new vault.
- **Up to twice a cap across a window edge.** Because windows are fixed, a burst at the end of one window and the start of the next can add up to twice the cap in a short time.
- **The API's pre-check is not the safety net.** The vault's own limits are. The API only checks first and reports.
- **Testnet only.** Nothing here has had an independent audit. Do not use it with real funds.
- **Explorer paths for Hedera are unconfirmed.** See `docs/unverified-values.md`.

## Checks

```bash
bun run secret-scan      # looks for keys, tokens and passwords in the project, never prints them
bun run hooks            # run the secret scan before every commit
bun run ci               # everything: scan, lint, types, contract tests on every network, services, proof check
```

The same steps run on every push through `.github/workflows/ci.yml`.
