# Marketplace listing: Phoenix agent trust-check

Circle reviews listings by hand. This listing is for the **Arc** paywall only: Circle's Agent Marketplace catalogs USDC services, so the Hedera (HBAR) paywall is not part of it. Send the request through the intake form in "Get listed" (https://developers.circle.com/agent-stack/agent-marketplace/get-listed). It is a submission, not a publish button. Nothing here has been submitted.

## What to send

| Field | Value |
|---|---|
| Service | Phoenix agent trust-check |
| Endpoint | `GET /trust-check/{agentId}` on a **public https address you deploy** (the paywall listens on `127.0.0.1` by default, so it is not reachable until you host it) |
| Price | 0.01 USDC per call |
| Network | Arc testnet (`eip155:5042002`), through Gateway nanopayments |
| Payout wallet | The vault owner address, `0x549748Fa715A6639c143f33D94f335ebfB8bA19f` |
| Description | Pay per call for an ALLOW, WARN or DENY verdict and a 0 to 1000 reputation score for an ERC-8004 agent, with the reasons. |
| OpenAPI | `docs/x402/openapi.json`. The form needs it **published** at a public address. |
| Category | Agent trust and reputation |
| Example request | `GET /trust-check/22` |

## Evidence to include

- An unpaid request returns 402 with the price (`PAYMENT-REQUIRED` header).
- A paid request returns 200 with the verdict and score. Not yet shown on a public address; see `docs/x402.md`.
- `GET /health` as the health check.

## Before you submit

1. Host the paywall on a public https address (see the deploy options in the workbench header).
2. Publish `docs/x402/openapi.json` at a public address.
3. Check the payout wallet is the address you want.
4. This is on a **testnet**. Say so in the form.
