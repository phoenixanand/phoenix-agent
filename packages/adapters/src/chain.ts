import { defineChain, type Chain } from 'viem'
import type { NetworkConfig } from '@config'

/** A viem chain built entirely from config. */
export function chainFor(cfg: NetworkConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: cfg.name,
    nativeCurrency: { name: cfg.nativeToken.symbol, symbol: cfg.nativeToken.symbol, decimals: cfg.nativeToken.decimals },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  })
}
