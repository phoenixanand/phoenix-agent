# API

`services/api` is the HTTP door for the dashboard (read-only vault state and history) and for the agent (payments). It holds the operator key only. It never holds the owner or guardian key.

Run it with `bun run api` (needs `PHOENIX_NETWORK`). It listens on `127.0.0.1:8788` by default. In the preview, the dashboard reaches it through the Vite `/api` proxy, so it is never exposed directly.

## Routes

| Route | Purpose |
|---|---|
| `GET /health` | Alive check: network, vault, how far the history is indexed, and whether payments are enabled. |
| `GET /config` | Network name, chain, explorer links, payment asset and its units. |
| `GET /vault` | Balance, ceiling, freeze status, session, and the hourly, daily and per-category windows. |
| `GET /payments?limit=50` | Recent payments, newest first, with explorer links. |
| `GET /approvals`, `GET /approvals/<id>` | Payments waiting for the owner, and what the owner signs. See `docs/approvals.md`. |
| `POST /approvals/<id>/approve`, `POST /approvals/<id>/reject` | The owner's signed decision. No token: the signature is checked against the vault owner. |
| `GET /verdicts` | The last 50 payment checks, newest first (kept in memory). See `docs/reputation.md`. |
| `GET /agents/<agentId>` | An agent's passport from the ERC-8004 registry: owner, wallet, whether it is verified for this vault, and its registration file as plain text. See `docs/identity.md`. |
| `POST /pay` | The agent's payment door. Needs `Authorization: Bearer <API_AGENT_TOKEN>`. |

`POST /pay` takes `{ "to": "0x...", "amount": "1.5", "category": "api-calls", "requestId": "optional" }`.

## How a payment is handled

1. No agent token or no operator key means the door is shut (503).
2. A missing or wrong token is refused (401), and repeated bad attempts are limited (429).
3. Payments are rate limited (429).
4. The payee is checked (see `docs/reputation.md`). DENY is refused (403).
5. The vault is asked with a dry run as the operator. If a rule would stop the payment, the answer is 422 with the vault's reason, the attempt is logged, and the monitor is told so it can alert.
   Two cases do not end here: a payment only above the per-payment limit, and a payment the trust check warned about, answer **202** and wait for the owner (`docs/approvals.md`).
6. If the dry run itself cannot run, nothing is sent (503). The payment fails closed.
7. Otherwise the payment is sent, one at a time, and the answer carries the transaction hash and explorer link.
8. A repeated `requestId` returns the saved answer instead of paying twice.

The vault's own limits are the final authority. The API only checks first and reports.

## Environment variables

See `.env.example`. The API reads `PHOENIX_NETWORK`, `PHOENIX_RPC_URL`, `OPERATOR_PRIVATE_KEY`, `API_AGENT_TOKEN`, `API_HOST`, `API_PORT`, `API_PAY_RATE_MAX`, `API_PAY_RATE_WINDOW_MINUTES`, `API_STATE_FILE`, `API_APPROVALS_FILE`, `APPROVAL_TTL_MINUTES`, `APPROVAL_MAX_PENDING`, `MONITOR_URL`, `MONITOR_INTERNAL_SECRET`, `PHOENIX_AGENT_ID`, `IPFS_GATEWAY_URL`, `TRUST_REQUIRE_AGENT`, `TRUST_FEEDBACK_CLIENTS`, `TRUST_FEEDBACK_TAGS`, `VAULT_ADDRESS` and `VAULT_START_BLOCK`.

## Tests

`bun run test:api` runs the API against a throwaway Anvil node (needs Foundry, and `forge build` first).
