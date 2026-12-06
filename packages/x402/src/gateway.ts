import { CHAIN_CONFIGS, GatewayClient } from '@circle-fin/x402-batching/client'
import { formatUnits, type Hex } from 'viem'

export interface GatewayBalances {
  /** USDC in the buyer's own wallet, base units. */
  wallet: bigint
  /** USDC in the Gateway balance that can be spent on x402 payments. */
  gatewayAvailable: bigint
  gatewayTotal: bigint
}

/** The two things a buyer does with its Gateway balance. A seam, so tests need no network. */
export interface GatewayAccount {
  readonly address: Hex
  balances(): Promise<GatewayBalances>
  /** Moves USDC from the buyer's wallet into its Gateway balance. */
  deposit(amount: bigint): Promise<{ approvalTxHash: Hex | null; depositTxHash: Hex }>
}

/** Circle's Gateway client for Arc testnet, signing with the operator key. */
export function createGatewayAccount(o: { privateKey: Hex; rpcUrl?: string }): GatewayAccount {
  const client = new GatewayClient({ chain: 'arcTestnet', privateKey: o.privateKey, ...(o.rpcUrl ? { rpcUrl: o.rpcUrl } : {}) })
  return {
    address: client.address,
    async balances() {
      const b = await client.getBalances()
      return { wallet: b.wallet.balance, gatewayAvailable: b.gateway.available, gatewayTotal: b.gateway.total }
    },
    async deposit(amount) {
      const r = await client.deposit(formatUnits(amount, 6))
      return { approvalTxHash: r.approvalTxHash ?? null, depositTxHash: r.depositTxHash }
    },
  }
}

/** The Arc testnet USDC and Gateway Wallet addresses the Gateway SDK itself uses. The buyer pins to these. */
export const ARC_TESTNET_GATEWAY = {
  usdc: (CHAIN_CONFIGS.arcTestnet.tokens.USDC?.address ?? '') as string,
  gatewayWallet: CHAIN_CONFIGS.arcTestnet.gatewayWallet as string,
}
