# Reputation and payment checks

Before the API sends a payment, it checks the payee. The method is in `docs/scoring-method.md`; this page is about how it behaves.

## What happens to a payment

`POST /pay` can name the agent being paid:

```json
{ "to": "0x...", "amount": "1.5", "category": "api-calls", "payeeAgentId": "22" }
```

| Verdict | Answer | What happens |
|---|---|---|
| ALLOW | 200 | The payment goes on to the vault's own checks and is sent. |
| WARN | 202, `status: "pending_approval"` | **Not sent yet.** The owner is alerted and decides in the dashboard. See `docs/approvals.md`. (A server with approvals switched off answers 409, `held`.) |
| DENY | 403, `status: "denied"` | **Not sent.** The owner is alerted. The reasons are in the answer. |
| Cannot be checked | 503, `trust_check_unavailable` | **Not sent.** The node or registry could not be read. Nothing is guessed. |

All four answers include the verdict and its reasons, except the 503. A repeated `requestId` gets the same answer.

Without `payeeAgentId`, only the other rules apply: a payee the vault has not paid before waits for the owner (WARN), and so does an amount at or above 80% of the per-payment limit. This means **the first payment to a new payee waits for the owner's approval.** Set `TRUST_REQUIRE_AGENT=true` to refuse payments that name no agent at all.

When an agent id is named, its registered wallet must be the address being paid, or the payment is refused. The registry is read fresh for every payment. A computed score is reused for five minutes.

## Reading the checks

- `GET /agents/<agentId>` returns the agent's passport, including its score, confidence, what drove it, and which tags were read.
- `GET /verdicts` returns the last 50 payment checks, newest first. They are kept in memory and start empty when the API starts.
- The dashboard shows both: the score gauge on the Agent identity card, and a Payment checks list.

## Settings

| Variable | Meaning |
|---|---|
| `TRUST_REQUIRE_AGENT` | `true` refuses a payment that names no agent. Default `false`. |
| `TRUST_FEEDBACK_CLIENTS` | Comma-separated addresses. When set, only these reviewers count. |
| `TRUST_FEEDBACK_TAGS` | Extra tags to read, like `payment_reliability:percent,reachable2:binary`. `percent` reads 0 to 100, `binary` reads 0 or 1. |
| `PHOENIX_AGENT_ID` | The agent id registered for this vault's operator. |
| `IPFS_GATEWAY_URL` | A gateway you trust, for agent registration files. |

The score floor (200), the comfort level (600) and the 80% rule are in `packages/trust/src/scoreConfig.ts`.

## Limits

- The check is a server pre-check. The vault's own limits are the authority; the check can only make the API stricter.
- A WARN payment waits for the owner. Once approved, it is sent by the vault's approved-payment path, which still applies every budget, the allowlist and the freeze.
- Reading a score takes a few seconds on a public node, and longer for agents with many reviewers.
