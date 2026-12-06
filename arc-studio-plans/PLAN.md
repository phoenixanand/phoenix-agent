## Implementation Plan: Phoenix Agent Spending Vault

### Summary
Phoenix is a spending vault and trust layer for AI agents. The agent key can only call pay(); hourly, daily and per-category caps, an allowlist and a freeze switch are enforced onchain. A monitor sends alerts, a dashboard shows live state, and one codebase runs on Arc testnet (USDC, ERC-20) and Hedera testnet (native HBAR). Steps 1-7 deliver the core vault. Phases 8-11 then add the A-Identity-style features you chose (agent identity and KYA, reputation score and verdict, human approval, x402 and Gateway nanopayments). Build runs stop after every step and every phase and wait for approval.

Decisions from the user's answers:
- Blocked payments: vault keeps strict reverts. Agent pays through services/api, which dry-runs with eth_call as the operator, decodes and logs the revert reason, and reports blocked attempts to the monitor. If the dry-run cannot run, refuse (fail closed).
- Windows: fixed windows that start at the first payment after the previous window expires. Hourly 1h, daily 24h, category 24h.
- Layout: monorepo as specified; root Vite preview points at apps/dashboard.

### Verified and unverified values
Confirmed from official sources:
- Arc testnet: chainId 5042002, RPC https://rpc.testnet.arc.io, explorer explorer.testnet.arc.io, USDC 0x3600000000000000000000000000000000000000 (ERC-20 view 6 decimals, native view 18, same balance, never summed), faucet https://faucet.circle.com, CCTP domain 26, Gateway testnet contracts published (cctp and gatewayNanopayments true). Public RPC eth_getLogs limit is 10,000 blocks (monitor default 9,999).
- Hedera testnet: chainId 296, RPC https://testnet.hashio.io/api, HBAR 18 decimals EVM side. Circle lists testnet USDC as HTS 0.0.429274; mirror node confirms symbol USDC, 6 decimals.

Unconfirmed (TODO-VERIFY comment, null in config, kept out of code paths):
1. Hedera USDC EVM address. Derived long-zero form 0x0000000000000000000000000000000000068cda is not yet checked against HashScan / mirror node evm_address. Hedera vault pays native HBAR, so nothing depends on it.
2. Hedera ERC-8004 registries. The user supplied IdentityRegistry 0x8004A818BFB912233c491871b3d84c89A494BD9e and ReputationRegistry 0x8004B663056A597Dffe9eCcC1965A193B7388713. The Hedera testnet mirror node shows contracts at both addresses (0.0.7919997 and 0.0.7919998) plus a ValidationRegistry at 0x8004Cb1BF31DAf7788923b405b754f57acEB4272 (0.0.7919999). All three are proxies, the Reputation and Validation ones were initialised with the Identity address, and each has an admin key (upgradeable). Still to verify in step 1 before they go into config: live eth_getCode and eth_call checks (the mirror record's expiry timestamp is in the past, so confirm they are still alive), that the implementation matches the reference ERC-8004 ABI, and that Arc uses the same implementation. Until then they stay null in the code path. These replace the earlier conflicting fork-README addresses, which are dropped.
3. Arc testnet ERC-8004 registries. Seen only in a third-party source (0x8004A818..., 0x8004B663..., 0x8004Cb1B...). Confirm against docs.arc.io Contract Addresses in step 1, else null.
4. Explorer paths (explorerTxPath, explorerAddressPath) for Arc explorer and HashScan.
5. Arc features.memo and features.multicallFrom: no primary source found. If unconfirmed in step 1, stop and ask the user.
6. Hedera faucet URL.
7. Hashio eth_getLogs range limit (relay default 1000; config carries 999 until confirmed).
8. Hedera x402 (phase 12). User-supplied: facilitator https://x402.org/facilitator, packages `@x402/hedera` (client) and `@x402/core` + `@x402/hedera` (server), assets HBAR (`0.0.0`) or a testnet USDC. Not yet verified: (a) that the facilitator's `/supported` lists the `exact` scheme on `hedera:testnet` and its fee payer account (I could not reach it when asked; web lookups were rate-limited); (b) the current package versions; (c) whether `transferExecutor` is usable with our vault. The config `x402` block stays null until (a) passes.
9. Hedera testnet USDC token ID conflict. The user gave `0.0.6001`. Circle's published testnet USDC and the Hedera mirror node (symbol USDC, 6 decimals) say `0.0.429274`. `0.0.6001` appears in the `@x402/hedera` README only as an example default asset, and I have not confirmed what token it is. Config uses `0.0.429274` as the only candidate; `0.0.6001` is not used unless it is confirmed on the mirror node. HBAR (`0.0.0`) is unaffected and is the default x402 asset for the vault float.

Proposed additive config fields (needs user confirmation): nativeToken.sdkDecimals (8 on Hedera), paymentAsset: 'stablecoin' | 'native', rpc: { maxLogRange, pollIntervalMs }.

### Architecture
- Blockchain: Arc testnet (USDC 6-decimal ERC-20 view) and Hedera testnet (native HBAR, weibar on EVM side). config/local.ts for local Anvil. Testnet only. PHOENIX_NETWORK selects the active config; a validator rejects null values on any code path that needs them.
- Contract:
  - PhoenixVaultBase (abstract, all policy logic, one internal _send hook = contract-side adapter pattern).
  - PhoenixVaultErc20 (Arc): SafeERC20, fund() pulls via transferFrom.
  - PhoenixVaultNative (Hedera): call{value}, payable fund(), rejects amounts that are not a whole tinybar (multiple of 1e10 weibar).
  - Roles: owner immutable (no transfer in v1); operator only pay() and payApproved() (owner-signed approvals, see Phase 10); guardian only freeze(); owner freezes, unfreezes, sets caps/categories/allowlist/ceiling/session expiry/operator/guardian, withdraws.
  - pay(to, amount, category) order: operator, not frozen, session not expired (valid through expiry second), payee allowlisted, payee not the vault, amount <= ceiling, category exists, hourly cap, daily cap, category cap. State updated before transfer; ReentrancyGuard. Allowlist setter rejects zero address and the vault (Arc reverts value sends to 0x0).
  - Windows store {start, spent}; if block.timestamp >= start + length they reset and start now. A payment exactly at start + length lands in a new window (tested). BudgetWarning fires once per window when spend first crosses 80% of cap. Zero caps rejected (fail closed).
  - Events: Paid, BudgetWarning, Frozen, Unfrozen. Error names use a distinct scheme (VaultFrozen, CategoryUnknown, ...) so they never collide with state variables.
  - Documented limits: fixed windows allow up to 2x a cap across a boundary; no owner transfer, so moving ownership means deploying a new vault.
- Adapters (packages/adapters): PaymentAdapter { pay(to, amount, category), balance(), fund(amount) }. Amounts are bigint in the vault accounting unit (6 decimals on Arc, weibar on Hedera). Erc20UsdcAdapter reads decimals from config, checks allowance, approves exact amount (never infinite). NativeHbarAdapter exposes explicit weibarToTinybar / tinybarToWeibar that throw on any remainder. No implicit conversion anywhere.
- Monitor (services/monitor): polls eth_getLogs every 10-15s in chunks of rpc.maxLogRange; cursor saved only after dispatch; atomic JSON file store for cursor and alert state; alert keys vault:window:windowStart:threshold so each fires once per window. Severity: info (payment above threshold), warning (80%), critical (freeze, repeated blocked attempts). Channels: Telegram, SMTP email, Discord webhook (env-enabled). Auto-freeze rule: more than AUTOFREEZE_N payments in AUTOFREEZE_M_MINUTES to a new payee. POST /freeze: bearer token (constant-time compare), in-memory rate limit, confirm field must equal "FREEZE <vault address>", simulate then sign with guardian key. POST /internal/blocked (shared secret) receives blocked-attempt reports. Holds guardian key only.
- API (services/api): Hono. GET /config, GET /vault, GET /payments, POST /pay (agent-authenticated; eth_call dry-run as operator, decode and log revert reason, report blocked to monitor; refuse if dry-run cannot run; otherwise sign and send). Holds operator key only.
- Frontend (apps/dashboard): React + Tailwind + viem, wagmi/ConnectKit for wallet. Shows network name, vault address with explorer link, balance, per-window progress bars, payment history with explorer links, freeze status. Freeze button requires a confirmation dialog and calls freeze() from the connected owner/guardian wallet (no freeze token in the browser; monitor /freeze is for automation/ops). All explorer links generated from config.
- Wallet: ConnectKit, chains built from config via defineChain.
- Secrets: env only; .env.example committed, .env ignored. Owner key used only to deploy/administer from the user's shell, never given to a service.

### Added features (phases 8-11)
Scope decisions: build them after the 7 core steps, each phase with its own approval stop. Arc-only for anything Hedera lacks. Hedera keeps the core vault, alerts, dashboard and the approval flow, and the config shows what is unavailable. Update: ERC-8004 registries were found on Hedera testnet (see unverified item 2), so identity and reputation (phases 8-9) also run on Hedera once those addresses are verified and non-null; they turn on only when the registry addresses are non-null. Circle Gateway nanopayments stay Arc-only and follow `features.gatewayNanopayments`. Hedera gets its own x402 rail, the native `exact` scheme from `@x402/hedera`, in phase 12. Phoenix stays on Arc and Hedera testnets; no non-EVM chains.

- Vault change made now, in step 2 (the vault cannot be upgraded, so it must exist before deployment): `payApproved(to, amount, category, nonce, deadline, ownerSignature)`, callable only by the operator. The owner signs an EIP-712 approval bound to the chain ID, the vault address, and the exact payee, amount, category, nonce and deadline. The nonce is single-use. It runs every `pay()` check except the per-payment ceiling (the owner's signature replaces it): not frozen, session valid, payee allowlisted, hourly, daily and category caps all still apply. Signatures are checked with OpenZeppelin SignatureChecker. The owner never sends a transaction or shares a key to approve. The owner can still do `withdraw` as before; there is no `ownerPay` override that skips caps.
- Phase 8, agent identity and KYA (Arc, and Hedera once its registries are verified): `packages/trust` reads the ERC-8004 IdentityRegistry (owner, agentURI, `getAgentWallet`). KYA is verified when the registry's agent wallet equals the vault operator, set by the agent signing an EIP-712 proof of wallet control. `GET /agents/:agentId` returns the passport. The registration file is fetched as untrusted data: https/ipfs/data only, no private-network addresses, size and time limits, displayed as plain text. Registry ABIs come from the deployed contracts, and registry addresses must be verified first (Arc testnet addresses are in the unverified list). There is no reverse lookup from an address to an agent ID, so `POST /pay` takes an optional `payeeAgentId` and the API checks that its registered wallet equals the payee.
- Phase 9, reputation and verdict (Arc, and Hedera once its registries are verified; Hedera reputation data is likely sparse, so scores there will often be low-confidence and the verdict reasons say so; the registries are upgradeable, which the scoring doc notes as a trust assumption): a deterministic 0-1000 score, computed off-chain in `packages/trust` from ReputationRegistry and ValidationRegistry data, with feedback weighted by recency decay, volume, registration age and validation results. The Sybil check ignores feedback from the agent's owner and own wallet, counts each client once, and caps each client's weight. All weights and thresholds live in a versioned config, and a published method document plus golden-vector tests prove the same inputs always give the same score. Verdict: DENY if KYA fails, the agent is unknown when policy requires one, or the score is below `denyBelow`; WARN if the score is below `allowAbove`, the payee is new, or the amount is near the ceiling; otherwise ALLOW. Every verdict returns its reasons. The verdict is checked by `services/api` before every payment: DENY refuses, WARN becomes a pending approval, and a failed check also refuses (fail closed). This is a server pre-check; the vault's own limits remain the onchain source of truth, and the README says so. Phoenix only reads reputation in v1; it does not post feedback.
- Phase 10, human approval flow (both networks): when a payment is above the ceiling, or the verdict is WARN, `POST /pay` returns 202 with an approval ID instead of failing. The API stores the pending request with an expiry and the monitor alerts the owner. In the dashboard the owner reviews it and signs the EIP-712 approval in their wallet, or signs a rejection. The API checks that the signature recovers to the vault owner, dry-runs `payApproved` as the operator, then sends it. Expired or rejected requests never execute. No owner key and no approval token is ever stored on the server.
- Phase 11, x402 with Circle Gateway nanopayments (Arc), both directions (the Seller, Buyer and key bullets below describe this Arc rail; Hedera follows in phase 12):
  - Seller: a small payment gate in front of a paid trust-check endpoint (verdict and score for an agent ID) using Circle's Gateway middleware on Arc testnet with the testnet facilitator set explicitly. The API is not Express, so the gate is a thin Express proxy in `services/paywall`. A listing package (OpenAPI spec and metadata) is prepared for Circle's manual marketplace review; it is a submission, not instant publication.
  - Buyer: the agent pays other x402 APIs from a Gateway balance. Gateway spending happens off-chain, outside the vault's caps, so the vault's caps apply to how much USDC is moved into that float: it is topped up through `pay()` under an `x402` category with its own cap. The buyer client refuses any `402` that asks for a network other than the configured one, any price above a per-call limit, any seller whose verdict is DENY, and any session total above a budget. `402` responses are treated as untrusted data.
  - Key decision for you at the start of this phase: by default the operator address doubles as the Gateway buyer wallet, so the backend still holds only the operator and guardian keys. A dedicated buyer key is the alternative and would be an exception to your two-key rule. I'll ask before building.
- Phase 12, x402 on Hedera (native `exact` scheme, `@x402/hedera`): a separate rail from Gateway. It is x402 v2 on `hedera:testnet`, paying in native HBAR (asset `0.0.0`, amounts in tinybars) or HTS USDC (`0.0.429274`, 6 decimals). The buyer signs a native Hedera transfer with a Hedera account ID (`0.0.x`) and key, not an EVM transaction, and a facilitator adds its signature, pays the network fee and submits it. Consequences for the design:
  - Seller: a paid trust-check route using `@x402/core` and the `@x402/hedera` server scheme, with `payTo` set to a Hedera account ID. The facilitator is the one you supplied, https://x402.org/facilitator; at the start of phase 12 I check its `/supported` response for `exact` on `hedera:testnet` and read its fee payer from there. If it does not list Hedera testnet, the seller and buyer stay disabled (fail closed) and I come back to you for an alternative.
  - Buyer: same guards as Arc (network must be `hedera:testnet`, per-call price limit, DENY seller refused, session budget, `402` treated as untrusted). Its HBAR float is topped up by the vault's `pay()` under the `x402` category, so the vault caps still bound the exposure. Amounts cross between the vault's weibar and the x402 tinybar only through the adapter's explicit conversion, which rejects any remainder. The operator's ECDSA key can be the buyer (same default as Arc), which needs its Hedera account to exist and hold HBAR. HTS USDC would also need the account associated with the token; HBAR does not.
  - Not batched or streaming: each request settles on its own, unlike Gateway nanopayments.
  - Possible later upgrade: the spec's `transferExecutor` method is meant for funds held in a contract, such as vault or spend-policy contracts. That could let the Hedera vault pay x402 directly under its own caps, with no separate float. It needs a vault-side change and a facilitator that admits our executor, so it is not in this plan. I'll read the spec and bring you the options at the start of phase 12.
  - Config: a new `x402: { kind: 'gateway-nanopayments' | 'hedera-exact' | null, network, facilitatorUrl }` block replaces guessing from `features`. `features.gatewayNanopayments` stays false on Hedera, as you specified.
- Dashboard additions: an identity card with KYA badge, a score gauge with verdict history, an approvals queue with sign and reject, and an x402 panel for spend and earnings. A panel whose feature is not configured for the active network shows "unavailable on this network", driven by config. On Hedera that is the identity and score panels only while their registries are unverified, and the x402 panel until phase 12.

### Files to Create/Modify
1. package.json (modify) - workspaces (packages/*, services/*, apps/*); scripts ci, secret-scan, config:check.
2. vite.config.ts (modify) - root apps/dashboard; aliases @config, @phoenix/adapters.
3. .gitignore, .env.example - ignore .env*, keys, state files; list every variable without values.
4. config/types.ts - NetworkConfig type including additive fields.
5. config/arc-testnet.ts, config/hedera-testnet.ts, config/local.ts - per-network config; unverified values null with TODO-VERIFY.
6. config/index.ts - PHOENIX_NETWORK loader, validator, txUrl/addressUrl helpers.
7. config/export-foundry.ts - writes network parameters for Foundry tests (contracts/test/generated/network.json).
8. docs/unverified-values.md - the unverified list, kept current.
9. contracts/PhoenixVaultBase.sol, PhoenixVaultErc20.sol, PhoenixVaultNative.sol, interfaces/IPhoenixVault.sol - vault and the two payment paths.
10. contracts/test/PhoenixVault.base.t.sol, PayReverts.t.sol, Windows.t.sol, FreezeRoles.t.sol, OperatorRestrictions.t.sol, Approvals.t.sol, Erc20Path.t.sol, NativePath.t.sol, mocks/MockUSDC.sol - every revert, window boundary, freeze permission, operator limit, signed-approval path, both paths.
11. packages/adapters/src/{types,units,Erc20UsdcAdapter,NativeHbarAdapter,index}.ts and *.test.ts - adapters and unit tests.
12. contracts/script/DeployPhoenixVault.s.sol, scripts/deploy.ts - per-network deployment reading config.
13. services/monitor/src/{index,poller,store,alerts/*,rules,freeze,server}.ts, test/anvil.integration.test.ts - monitor and tests.
14. services/api/src/{index,vault,pay,dryRun}.ts - API.
15. apps/dashboard/{index.html,src/*} - dashboard.
16. scripts/secret-scan.sh, scripts/install-hooks.sh, scripts/ci.sh, .github/workflows/ci.yml - secret scan, pre-commit hook, CI over arc-testnet, hedera-testnet, local, plus the Anvil monitor test.
17. scripts/record-proof.ts, docs/proof/{arc-testnet,hedera-testnet}.json - proof page data.
18. docs/README.md, docs/{monitor,api,adapters,dashboard,contracts}.md - main README (design decisions, limitations) and short per-service READMEs.

Phase 8-11 files:
19. packages/trust/src/{erc8004,kya,passport,safeFetch,index}.ts and tests - registry reads, KYA check, safe registration-file fetch (phase 8).
20. packages/trust/src/{score,verdict,scoreConfig}.ts, docs/scoring-method.md, tests with golden vectors - deterministic score and verdict (phase 9).
21. services/api/src/{agents,approvals,trustGate}.ts and services/api/src/approvals.store.ts - passport route, pending approvals, verdict check before pay (phases 8-10).
22. services/monitor/src/alerts/approvalNeeded.ts - owner alert for pending approvals (phase 10).
23. services/paywall/src/{index,paidTrustCheck}.ts, packages/adapters/src/x402Buyer.ts, docs/marketplace/{openapi.yaml,listing.md} - seller gate, guarded buyer client, listing package (phase 11).
24. apps/dashboard/src/{IdentityCard,ScoreGauge,ApprovalsQueue,X402Panel}.tsx - new dashboard panels, hidden when config says unavailable.
25. docs/{identity,reputation,approvals,x402}.md - one short README per feature.
26. services/paywall/src/hedera/*, packages/adapters/src/x402HederaBuyer.ts - Hedera exact-scheme seller route and guarded buyer (phase 12).

Existing starter files (src/, scripts/self-deploy.ts, scripts/compass-deploy*.ts) are left alone. foundry.toml gains fuzz settings and ffi/fs_permissions for network-parameter tests in step 2.

### Initial vault settings (step 4)
Agreed with the user: start small, up to 15 dollars on Arc, and let the owner change limits later (owner-only settings panel in step 6; the contract already allows it). Values live in a deploy values file and env, never in code.
- Owner: one key, `DEPLOYER_PRIVATE_KEY` in `.env`, used on both chains. Operator and guardian: fresh keys generated by the deploy script, which prints addresses only and stores the keys in `.env`. The user funds the operator with gas (about 5 HBAR on Hedera, a little USDC on Arc).
- Session: 7 days.
- Arc (USDC): ceiling 5, hourly cap 10, daily cap 15, category `api-calls` cap 15.
- Hedera (HBAR, proposed because testnet HBAR has no dollar value and the faucet is limited): ceiling 1, hourly cap 2, daily cap 5, category `api-calls` cap 3. Needs the user's confirmation or edit.

### Build Sequence
Each step stops for user approval.
1. Scaffold and configs: workspaces, .gitignore, .env.example, config types, three config files, loader/validator. Check the unverified list against Arc/Hedera docs, HashScan and mirror node. Report confirmed vs TODO-VERIFY and ask about any value that cannot be confirmed.
2. PhoenixVault and tests: base, ERC-20 and native vaults, including `payApproved` with EIP-712 owner approvals; forge test for every revert path, window boundary, role restriction, approval replay, wrong signer, expired and mismatched approvals, both transfer paths. Report which Arc runtime behaviors the tests cover and which standard Anvil cannot reproduce.
3. Adapters and tests: Erc20UsdcAdapter and NativeHbarAdapter; decimal conversion tests against both configs, including rejection of sub-tinybar amounts.
4. Deployment scripts: Arc via the sandbox deploy path; Hedera needs a funded testnet key from the user, who runs the provided command locally. Both record addresses with explorer links from config.
5. Monitor and API: poller, store, alerts, rules, /freeze, /internal/blocked; API dry-run POST /pay. Anvil integration test shows a BudgetWarning produces exactly one alert, also after restart and replayed range.
6. Dashboard: UI, preview wired to apps/dashboard, explorer links checked on both networks.
7. Proof data and README: docs/proof/*.json, README with design decisions, per-service READMEs; run secret scan and the full CI script.
8. Phase 8, agent identity and KYA (Arc and Hedera): verify the registry addresses on each network first and ask if they cannot be confirmed; build `packages/trust` registry reads, KYA check, safe registration-file fetch, `GET /agents/:agentId`, and the dashboard identity card. Stop for approval.
9. Phase 9, reputation and verdict (Arc and Hedera): build the deterministic score and ALLOW / WARN / DENY verdict with reasons, publish the method, add the verdict check in front of every `POST /pay` (fail closed), and add the score gauge. Stop for approval.
10. Phase 10, human approval flow (both networks): pending approvals in the API, owner alert, wallet-signed approve and reject in the dashboard, `payApproved` execution after a dry-run. Stop for approval.
11. Phase 11, x402 with Gateway nanopayments (Arc): ask the buyer-key question first, then build the seller gate and listing package, the guarded buyer client and the `x402` float category, and the dashboard panel. Test with testnet funds only. Stop for approval.
12. Phase 12, x402 on Hedera (`@x402/hedera`): first confirm the package version, choose and verify a Hedera testnet facilitator with you, and read the `transferExecutor` option and report whether it fits the vault. Then build the Hedera seller route, the guarded buyer with the HBAR float, the explicit tinybar conversion and the config block. Test on Hedera testnet only. Stop for approval.

### Done When
- [ ] config/ has three files with identical shape; no chain-specific value outside config/; PHOENIX_NETWORK selects the network.
- [ ] Every unverified value is null with a TODO-VERIFY comment and is not used by any code path.
- [ ] forge test passes: every revert path, exact-reset-time boundary on all three windows, freeze/unfreeze permissions, operator restrictions, ERC-20 and native paths.
- [ ] The operator cannot do anything except call pay() or payApproved().
- [ ] Adapter tests pass for 6-decimal USDC and 18-decimal weibar to 8-decimal tinybar with no implicit conversion.
- [ ] Anvil integration test shows exactly one alert per BudgetWarning.
- [ ] /freeze rejects missing/wrong token, rate-limited calls, and missing/wrong confirm; keys are never logged.
- [ ] A blocked payment through POST /pay is dry-run, logged with its revert reason, and alerted; if the dry-run cannot run the payment is refused.
- [ ] Dashboard shows network name, vault link, balance, window bars, history, freeze status; freeze button asks for confirmation; every transaction links to the right explorer.
- [ ] scripts/ci.sh passes for arc-testnet, hedera-testnet and local; secret scan clean.
- [ ] README documents the no-owner-transfer limitation and the 2x boundary burst.
- [ ] A `payApproved` call fails for a replayed nonce, a wrong signer, an expired deadline, or any changed payee, amount or category, and it still respects freeze, session expiry, the allowlist and all three caps.
- [ ] Phase 8: a passport lookup returns owner, agent wallet and KYA status for a real Arc testnet agent, and unsafe registration URIs are rejected.
- [ ] Phase 9: golden-vector tests give identical scores on every run; every verdict lists its reasons; DENY and a failed check both refuse a payment before it reaches the vault.
- [ ] Phase 10: an above-ceiling payment returns a pending approval, executes only after the owner's wallet signature, and never executes once rejected or expired. No owner key or approval token is stored on any server.
- [ ] Phase 11: the paid endpoint returns 402 unpaid and 200 paid on Arc testnet; the buyer refuses a wrong network, an over-limit price and a DENY seller; vault caps bound the x402 float.
- [ ] Phase 12: on Hedera testnet the paid endpoint returns 402 unpaid and 200 paid; the buyer refuses a wrong network, an over-limit price and a DENY seller; any weibar to tinybar conversion that would lose precision is rejected; vault caps bound the HBAR float.
- [ ] On Hedera, the identity and score panels work once the registries are verified (and read "unavailable" if they are not); the x402 panel works after phase 12 and reads "unavailable on this network" before it; the core vault, alerts, dashboard and approval flow work.

## Ready to build?
