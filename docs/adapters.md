# Payment adapters

One `pay()` flow, two ways of moving money. The active network's config decides which adapter you get.

```ts
import { loadNetwork } from '@config'
import { createAdapter, parseVaultAmount } from '@phoenix/adapters'

const cfg = loadNetwork()
const adapter = createAdapter({ cfg, vault, publicClient, operatorClient })
await adapter.pay(payee, parseVaultAmount(cfg, '1.5'), 'api-calls')
```

Every adapter has the same three calls: `pay(to, amount, category)`, `balance()` and `fund(amount)`.

## Which adapter runs where

| Network | Adapter | Money | Amounts are counted in |
|---|---|---|---|
| Arc testnet | `Erc20UsdcAdapter` | USDC through its ERC-20 interface | 6-decimal token units |
| Hedera testnet | `NativeHbarAdapter` | Native HBAR | tinybar (8 decimals), the unit a Hedera contract sees |

## No silent unit changes

- Amounts are a `VaultUnits` type, so a plain number or a JSON-RPC value cannot be passed by accident.
- All decimals and the Hedera scale come from config. Nothing in the adapters hardcodes 6, 8, 18 or 1e10.
- `parseVaultAmount` refuses extra decimals, negatives, exponents and empty text. It never rounds.
- On Hedera, a contract sees HBAR in tinybar (8 decimals), while JSON-RPC shows the same money as weibar (18 decimals, 1e10 times larger). The vault counts in tinybar, so every amount you give the adapter is tinybar, and `parseVaultAmount` refuses a ninth decimal.
- The one place a weibar value is needed is a transaction's `value` when funding. That conversion is explicit (`toWeibar`, from `vaultUnitsToWeibar`), and the reverse (`weibarToVaultUnits`) throws if any weibar would be lost.
- This was found on the live network, not in simulation. A local node has no relay, so the first Hedera vault counted in weibar and could not pay out. The corrected design is checked live by `bun run smoke --network hedera-testnet`.

## Failing closed

Before the first payment or funding, each adapter checks that the RPC is on the chain named in config. The ERC-20 adapter also checks the vault's token and the token's decimals. The native adapter checks that the vault has no unit-multiple constraint. If any check fails, nothing is sent.

`pay()` always dry-runs the call first. A rule failure comes back as an `AdapterError` whose `revert.name` is the vault's error, such as `HourlyCapExceeded` or `PayeeNotAllowed`. A transaction that lands but fails onchain is also an error.

## Funding

- **Arc:** `fund()` approves exactly the amount needed when the allowance is short, then funds. It never approves more, and it checks the funder's balance first.
- **Hedera:** `fund()` converts the tinybar amount to the weibar value JSON-RPC needs and sends it as native value.

## Categories

A category name is its UTF-8 bytes padded to 32 bytes, so it stays readable in an explorer. The owner registers the same name with `setCategory`.

## Keys

`pay()` needs the operator's wallet client. `fund()` needs any funded account's client. Pass only the clients you need. The owner key is never used by the adapters.

## Regenerating the ABIs

After changing a contract, run `forge build` then `bun run abi:gen`.

## Not covered here

Tests run on a local node, which does not reproduce Arc's own rules (such as blocklist reverts) or Hedera's relay behaviour. Step 4 checks those on the live testnets.
