# Network values: verified and unverified

Checked on 2026-12-06 against the live RPCs, the Hedera testnet mirror node, docs.arc.io and the x402.org facilitator. Anything still marked `TODO-VERIFY` in `config/` is listed under "Still unverified".

## Verified

| Value | Arc testnet | Hedera testnet | How it was checked |
|---|---|---|---|
| Chain ID | 5042002 | 296 | `eth_chainId` on each RPC |
| RPC | `https://rpc.testnet.arc.io` | `https://testnet.hashio.io/api` | Both answered |
| USDC (ERC-20 view) | `0x3600…0000`, 6 decimals | `0x…068cda` (HTS 0.0.429274), 6 decimals | `decimals()` and `symbol()` read live |
| Native token | USDC, 18 decimals (EVM view) | HBAR: 18 decimals over JSON-RPC, 8 (tinybar) inside contracts | docs.arc.io, Hedera docs, and a live deploy (see below) |
| Explorer | `explorer.testnet.arc.io`, `/tx/` and `/address/` | HashScan (see below) | Arc paths returned 200 with a real transaction |
| ERC-8004 Identity | `0x8004A818…BD9e` | same | Live proxy code, `name()`=AgentIdentity, version 2.0.0 |
| ERC-8004 Reputation | `0x8004B663…8713` | same | Live proxy, `getIdentityRegistry()` returns the Identity address |
| ERC-8004 Validation | `0x8004Cb1B…4272` | same | Live proxy, `getIdentityRegistry()` returns the Identity address |
| Registry implementations | identical on both chains | identical on both chains | Same implementation addresses and code hashes |
| Arc features | Gateway, CCTP (domain 26), Memo, Multicall3From | none | docs.arc.io |
| Hedera x402 facilitator | n/a | `https://x402.org/facilitator` | `/supported` lists `exact` on `hedera:testnet` |
| `eth_getLogs` limit | Explicit 8,000-block span accepted; docs say 10,000 | 1,000 blocks unfiltered (1,001 rejected) | Probed live |
| `@x402/hedera`, `@x402/core` | n/a | both 2.33.0 on npm | npm registry |

## Corrected input

- You suggested Hedera testnet USDC `0.0.6001`. The mirror node has no such token. `0.0.429274` is Circle's published testnet USDC and is what config uses. `0.0.6001` only appears as an example default in the `@x402/hedera` README.

## Found on the live network

- **Hedera contracts count in tinybar.** Inside a Hedera contract, `msg.value` and `address.balance` are in tinybar (8 decimals). JSON-RPC shows the same money as weibar (18 decimals). A local node cannot show this, so the first Hedera vault, built to count in weibar, could not pay out. The vault, adapter and tests now count in tinybar, and the live smoke test passes. `nativeToken.sdkDecimals` (8) is the contract-side unit; `nativeToken.decimals` (18) is the JSON-RPC view.
- **Hedera's relay serves a receipt before the new contract's code.** The deploy script now waits for the code to appear.

## Still unverified (marked `TODO-VERIFY` in config)

1. **HashScan paths** (`/transaction/` and `/contract/`). HashScan is a single-page app and returns 404 to scripts, so I could not check them. The deploy and smoke scripts print links built from them (see `docs/deployments.md`); please open one to confirm.
2. **Hedera faucet URL** (`https://portal.hedera.com/faucet`). The site blocks scripted requests. The URL comes from the `@x402/hedera` README.
3. **Arc Gateway facilitator URL** for x402. Confirmed in phase 11. Arc x402 stays off until then.

## Trust assumptions to carry forward

- The three ERC-8004 registries on both chains are proxies with admin keys, so their code can be upgraded. The scoring method will say so.
- The Hedera x402 fee payer is read from the facilitator's `/supported` response at runtime. It is not stored in config.
