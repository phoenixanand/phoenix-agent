import { defineChain, type Chain } from 'viem'
import { addressUrl, isNetworkName, NETWORKS, txUrl, type NetworkConfig } from '@config'

/** The static network config for the name the API reports, or null when this build does not know it. */
export function networkFor(name: string): NetworkConfig | null {
  return isNetworkName(name) ? NETWORKS[name] : null
}

export function chainFor(cfg: NetworkConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: cfg.name === 'arc-testnet' ? 'Arc Testnet' : cfg.name === 'hedera-testnet' ? 'Hedera Testnet' : 'Local',
    nativeCurrency: { name: cfg.nativeToken.symbol, symbol: cfg.nativeToken.symbol, decimals: cfg.nativeToken.decimals },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
    blockExplorers: cfg.explorerUrl ? { default: { name: 'Explorer', url: cfg.explorerUrl } } : undefined,
  })
}

export const networkLabel = (cfg: NetworkConfig) =>
  cfg.name === 'arc-testnet' ? 'Arc testnet' : cfg.name === 'hedera-testnet' ? 'Hedera testnet' : 'Local node'

export const explorerAddress = (cfg: NetworkConfig, address: string) => addressUrl(cfg, address)
export const explorerTx = (cfg: NetworkConfig, hash: string) => txUrl(cfg, hash)
