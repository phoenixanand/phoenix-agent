# Owner approvals

Some payments should not go out on the agent's say-so alone. Phoenix holds two kinds for the owner to decide:

- **Above the per-payment limit.** The vault refuses these on its own. The owner can lift that one limit for one specific payment by signing it.
- **Flagged by the trust check.** A WARN verdict (see `docs/reputation.md`) is held until the owner decides.

The owner decides in the dashboard, with their own wallet. **No owner key, and no approval token, is ever stored on a server.** The owner's signature is the only thing that can release a held payment.

## What the agent sees

`POST /pay` answers **202** with `status: "pending_approval"`, an `approvalId`, an expiry time and a `pollUrl`. Nothing has been sent. The agent checks `GET /approvals/<approvalId>` until the status changes:

| Status | Meaning |
|---|---|
| `pending` | Waiting for the owner. |
| `executed` | The owner signed and the payment was sent. `txHash` and `explorerUrl` are set. |
| `rejected` | The owner turned it down. It will never be paid. |
| `expired` | Time ran out (30 minutes by default). It will never be paid. |

Sending the same `requestId` again returns the same request, not a new one.

A payment is refused straight away, with no request made, when it would fail even with an approval: it is more than a budget has left, more than the vault holds, to a payee that is not allowed, in an unknown category, or while the vault is frozen. An approval lifts the per-payment limit only.

## What the owner does

In the dashboard's **Approvals** card the owner connects the owner wallet and either:

- **Approves.** The wallet signs a typed message naming the operator, payee, amount, category, a one-time number and a deadline. The API checks that the signature comes from the vault's owner, asks the vault whether the payment would pass, and only then sends it.
- **Rejects.** The wallet signs a rejection. It is a different kind of message, so it can never be used as an approval.

The monitor sends one alert for each new request.

## What stops a bad approval

| Attempt | Result |
|---|---|
| Signed by anyone but the owner | 401. Nothing moves. Repeated bad signatures are cut off (429). |
| Signature for a different request | 401. |
| Changed payee, amount, category, number or deadline | The signature no longer matches. |
| Used a second time | Refused by the vault. |
| After the deadline, or after a rejection | Never sent (410 or 409). The vault checks the deadline too. |
| Vault frozen, payee removed, session ended, or a budget used up since | Refused with the vault's reason. The request stays open until it expires. |
| The operator was changed | The signature is bound to the old operator and fails. |

The owner can also cancel a signed approval that has not been used by calling the vault directly. Cancelled approvals are reported as used.

## Limits

- At most 10 requests wait at once (`APPROVAL_MAX_PENDING`). More are refused with 429, so a runaway agent cannot bury the owner.
- Requests are saved in a file and survive a restart. A send that was cut off by a restart is checked against the vault again, never assumed.
- Anyone who can reach the API can read the list of requests and send a signature. That is safe: only the owner's own signature does anything. The API itself is not exposed beyond the preview proxy by default.
- A signature that is sent but not accepted is not stored. The owner can sign again.

## Settings

| Variable | Meaning |
|---|---|
| `APPROVAL_TTL_MINUTES` | How long a request stays open. Default 30, from 1 to 1440. |
| `APPROVAL_MAX_PENDING` | How many can wait at once. Default 10. |
| `API_APPROVALS_FILE` | Where requests are saved. Default `services/api/.state/<network>.approvals.json`. |

## Routes

| Route | Purpose |
|---|---|
| `GET /approvals` | The latest 50 requests, with what to sign for the open ones. |
| `GET /approvals/<id>` | One request. |
| `POST /approvals/<id>/approve` | `{ "signature": "0x..." }` from the owner wallet. |
| `POST /approvals/<id>/reject` | `{ "signature": "0x..." }` from the owner wallet. |
