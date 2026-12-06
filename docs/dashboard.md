# Dashboard

`apps/dashboard` shows the vault to its owner on **Arc testnet and Hedera testnet**. It is a React and Tailwind app served by Vite.

## Switching networks

The header has a switch: **Arc testnet (USDC)** and **Hedera testnet (HBAR)**. Each network has its own API process, its own vault and its own state, so choosing one changes every number, link and unit on the page. The choice is remembered in the browser (or set it with `?network=hedera-testnet` in the address). If the API for the chosen network is not running, the page says which command starts it (`bun run api` or `bun run api:hedera`) and the other network keeps working.

## What it shows

- Network, vault address and a link to the explorer.
- Vault balance and whether the vault is active or frozen.
- Hourly, daily and per-category limits, with how much is used and when each resets.
- Payment history with a link to the explorer for each payment.
- A freeze button. The owner or guardian wallet can freeze. Only the owner wallet can unfreeze. Both ask for confirmation first, and the wallet signs the transaction. No key or token is ever in the browser.

## Running it

1. Start the API for each network you want to see: `bun run api` (Arc testnet) and `bun run api:hedera` (Hedera testnet). Each needs a deployed vault for its network.
2. Start the dashboard: `bun run dev`.

The dashboard calls `/api/...` (Arc) or `/hedera-api/...` (Hedera) on its own address. The dev server forwards those calls to the two APIs (`http://127.0.0.1:8788` and `http://127.0.0.1:8790` by default, or `PHOENIX_API_URL` and `PHOENIX_API_URL_HEDERA`), so the APIs never have to be public. If the API is not running the page says so and offers a retry.

## Notes

- All numbers come from the API, which reads the vault onchain. The footer shows how fresh they are and how far the history has been read.
- Explorer links are built from the network config. The HashScan paths used for Hedera are still on the list in `docs/unverified-values.md`.
