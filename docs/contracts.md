# Contracts

Three contracts make up the vault. `PhoenixVaultBase` holds all the spending rules. `PhoenixVaultErc20` (Arc, USDC) and `PhoenixVaultNative` (Hedera, HBAR) only differ in how they move money.

## Who can do what

| Role | Can | Cannot |
|---|---|---|
| Owner | Set the ceiling, caps, categories, payees, session expiry, operator and guardian. Freeze, unfreeze, withdraw, cancel an approval. | Be changed. The owner is fixed at deployment. |
| Operator (the agent) | `pay()` and `payApproved()` | Change anything, freeze, or withdraw |
| Guardian | `freeze()` | Unfreeze, spend, or change anything |

The three addresses must all be different. Setting the operator or guardian to the zero address revokes it.

## What `pay()` checks, in order

1. The caller is the operator.
2. The vault is not frozen.
3. The session has not expired (it is still valid at the expiry second itself).
4. The payee is on the allowlist.
5. The payee is not the vault.
6. The amount is not zero and is at or below the per-payment ceiling.
7. The category exists.
8. The hourly cap.
9. The daily cap.
10. The category cap.

All checks pass before anything is written. Then the vault updates its counters, emits events, and only then sends the money.

## Budget windows

- Hourly is 1 hour, daily is 24 hours, and each category is 24 hours.
- A window starts with the first payment after the previous one ended. It resets when its full length has passed, so a payment exactly at the reset time opens a new window.
- `BudgetWarning` fires once per window, the first time spending reaches 80% of the cap.
- Lowering a cap below what is already spent blocks further payments and does not reset the spent amount.
- Removing a category and adding it back keeps its spending history.

## Owner-approved payments

`payApproved()` lets the owner approve one specific payment above the ceiling by signing it in a wallet. The signature fixes the operator, payee, amount, category, a one-time number and a deadline. It cannot be replayed, and it stops working if the operator is changed. Every other rule still applies, including the freeze, the allowlist and all three budgets. The owner can cancel an unused approval with `cancelApproval`.

## Chain differences

- **Arc (ERC-20).** Amounts use the USDC token's 6 decimals. The native and ERC-20 views of USDC are one balance, so the vault only uses the ERC-20 view and rejects plain native transfers. The token's own address cannot be an allowed payee.
- **Hedera (native).** Amounts are in tinybar (8 decimals), because that is what a Hedera contract sees for `msg.value` and its balance. JSON-RPC shows the same money as weibar, 1e10 times larger. The vault has an optional unit-multiple check (`unitScale`, refused with `AmountNotWholeUnit`); deployments set it to 1 because the vault already counts in tinybar.

## Limits to know about

- **No owner transfer in v1.** To move ownership, deploy a new vault.
- **Window edges.** Because windows are fixed, up to twice a cap can be spent in a short time across a boundary (the end of one window and the start of the next).
- **The owner can allow any payee**, including the operator or guardian address. The contract does not block that.
- **`PayeeIsVault` cannot trigger today.** The vault cannot be put on its own allowlist, so the allowlist check always fails first. The check stays as a second guard.
- **Freezing does not stop the owner.** The owner can still withdraw while frozen.
- **The guardian and owner functions are not reentrancy-guarded** (they spend nothing). Payments, withdrawals and funding are.

## Tests

Run with the network's settings from config, so both vault variants are tested on both sets of decimals:

```bash
eval "$(bun run config/export-foundry.ts arc-testnet)" && forge test
eval "$(bun run config/export-foundry.ts hedera-testnet)" && forge test
```

Add `--no-match-contract Invariants` to skip the slower invariant tests.
