# Monitor

`services/monitor` watches the vault, sends alerts and can freeze it. It holds the guardian key only. It never holds the owner or operator key.

Run it with `bun run monitor` (needs `PHOENIX_NETWORK`). It listens on `127.0.0.1:8787` by default.

## What it does

- Reads the vault's events on a timer, in block ranges the RPC accepts. The range shrinks by itself when the RPC pushes back.
- Starts at the deployment block, or a bounded lookback when that is unknown. It never starts at block 0.
- Saves its position and every sent alert in a small state file, so a restart sends nothing twice.
- Alerts by Telegram, Discord or email, each turned on by its own environment variables.

## Alerts

| Alert | Severity |
|---|---|
| Payment at or above `MONITOR_INFO_MIN` | info |
| A window reaches 80% of its cap (once per window) | warning |
| A payment was blocked | warning |
| Several blocked payments in a short time | critical |
| Vault frozen | critical |
| Vault unfrozen | info |
| Automatic freeze | critical |

Auto-freeze: more than `AUTOFREEZE_N` payments within `AUTOFREEZE_M_MINUTES` to a payee that first appeared inside that same window freezes the vault.

## Routes

| Route | Purpose |
|---|---|
| `GET /health` | Cursor, chain head, blocks behind, channels. |
| `POST /freeze` | Freeze the vault. Needs the bearer token `MONITOR_FREEZE_TOKEN`, a body `{ "confirm": "FREEZE <vault address>" }`, and is rate limited. |
| `POST /internal/blocked` | The API reports a blocked payment. Needs `MONITOR_INTERNAL_SECRET`. |

## Environment variables

See `.env.example`.

## Tests

`bun run test:monitor` runs the monitor against a throwaway Anvil node (needs Foundry, and `forge build` first).
