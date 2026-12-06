import { createPublicClient, createWalletClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from 'viem'
import { chainFor, createAdapter, erc20VaultAbi, rpcValueScale, weibarToVaultUnits } from '@phoenix/adapters'
import { createLogger, JsonStore } from '@phoenix/common'
import { getPassport, SCORE_CONFIG_V1 } from '@phoenix/trust'
import { ARC_TESTNET_GATEWAY, createGatewayAccount, createHederaSigner, GuardedBuyer, hederaRail, resolveOperatorAccount } from '@phoenix/x402'
import { createTrustGate } from './trustGate'
import { startApi, type ApprovalNotice, type BlockedNotice, type IdempotencyState } from './app'
import { ApprovalBook, emptyApprovals, type ApprovalsState } from './approvals'
import { loadApiConfig } from './config'
import { VaultIndex } from './indexer'
import { createX402Service, sellerCheckFrom, type SellerStats, type X402Service } from './x402'

async function main(): Promise<void> {
  const conf = loadApiConfig(process.env)
  const logger = createLogger({ secrets: conf.secrets })
  const chain = chainFor(conf.cfg)
  // A few retries with a pause: public nodes answer "limit exceeded" when several reads arrive together.
  const transport = http(conf.rpcUrl, { retryCount: 5, retryDelay: 400 })
  const publicClient = createPublicClient({ chain, transport })

  // Only the operator key is loaded here. No owner key, no guardian key.
  let adapter = null
  if (conf.operatorKey && conf.agentToken) {
    const account = privateKeyToAccount(conf.operatorKey)
    if (conf.target.operator && conf.target.operator.toLowerCase() !== account.address.toLowerCase()) {
      throw new Error('OPERATOR_PRIVATE_KEY does not match the operator recorded for this vault')
    }
    adapter = createAdapter({
      cfg: conf.cfg,
      vault: conf.target.vault,
      publicClient,
      operatorClient: createWalletClient({ account, chain, transport }),
    })
  } else {
    logger.warn('OPERATOR_PRIVATE_KEY or API_AGENT_TOKEN is not set: POST /pay is disabled')
  }

  const reportBlocked = async (notice: BlockedNotice): Promise<void> => {
    if (!conf.monitorUrl || !conf.internalSecret) return
    const res = await fetch(`${conf.monitorUrl}/internal/blocked`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${conf.internalSecret}` },
      body: JSON.stringify(notice),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw new Error(`monitor answered HTTP ${res.status}`)
  }

  const reportApproval = async (notice: ApprovalNotice): Promise<void> => {
    if (!conf.monitorUrl || !conf.internalSecret) return
    const res = await fetch(`${conf.monitorUrl}/internal/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${conf.internalSecret}` },
      body: JSON.stringify(notice),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw new Error(`monitor answered HTTP ${res.status}`)
  }

  const index = new VaultIndex({
    publicClient,
    vault: conf.target.vault,
    startBlock: conf.target.startBlock,
    maxLogRange: conf.cfg.rpc.maxLogRange,
    lookback: 5000n,
    minIntervalMs: 3000,
    logger,
  })
  // The built-in method, plus any extra feedback tags the owner chose to read.
  const scoreConfig = { ...SCORE_CONFIG_V1, acceptedTags: { ...SCORE_CONFIG_V1.acceptedTags, ...conf.trust.extraTags } }
  // Identity lookups need the registry address from config. Networks without one answer "unavailable".
  const registries = conf.cfg.registries
  const sources = registries
    ? {
        client: publicClient,
        identity: registries.identity as Address,
        reputation: registries.reputation as Address,
        validation: registries.validation as Address,
        maxLogRange: conf.cfg.rpc.maxLogRange,
      }
    : null
  const passports = registries
    ? async (agentId: bigint) =>
        getPassport({
          client: publicClient,
          chainId: conf.cfg.chainId,
          registry: registries.identity as Address,
          agentId,
          // Read at lookup time, so a changed operator is never checked against a stale address.
          operator: await publicClient.readContract({ address: conf.target.vault, abi: erc20VaultAbi, functionName: 'operator' }),
          fetchDeps: { ipfsGateway: conf.ipfsGateway },
          reputation: sources ? { sources, trustedClients: conf.trust.trustedClients, config: scoreConfig } : undefined,
        })
    : null

  // The check in front of every payment. A payment that cannot be checked is refused.
  const trust = createTrustGate({
    client: publicClient,
    registries: sources ? { identity: sources.identity, reputation: sources.reputation, validation: sources.validation } : null,
    maxLogRange: conf.cfg.rpc.maxLogRange,
    requireAgent: conf.trust.requireAgent,
    trustedClients: conf.trust.trustedClients,
    config: scoreConfig,
    ceiling: () => publicClient.readContract({ address: conf.target.vault, abi: erc20VaultAbi, functionName: 'perPaymentCeiling' }),
    isNewPayee: async (to) => {
      await index.sync()
      return !index.payments.some((p) => p.to.toLowerCase() === to.toLowerCase())
    },
  })

  // x402: the operator account pays other APIs. Off unless this network has a rail for it.
  let x402: X402Service | null = null
  let x402Off: string | undefined
  const x402Cfg = conf.cfg.x402
  const sellerStats = async (): Promise<SellerStats | null> => {
    const paywallUrl = conf.x402.paywallUrl
    if (!paywallUrl) return null
    try {
      const r = await fetch(`${paywallUrl}/stats`, { signal: AbortSignal.timeout(2000) })
      return r.ok ? ((await r.json()) as SellerStats) : null
    } catch {
      return null
    }
  }
  const limits = { maxPerCall: conf.x402.maxPerCall, sessionBudget: conf.x402.sessionBudget, maxDeposit: conf.x402.maxDeposit }
  if (!x402Cfg || !x402Cfg.facilitatorUrl) {
    x402Off = `Payments to other x402 APIs are not available on ${conf.cfg.name}.`
  } else if (!conf.operatorKey) {
    x402Off = 'The buyer is the vault operator account, and no operator key is set on this server.'
  } else if (x402Cfg.kind === 'gateway-nanopayments') {
    if (conf.cfg.stablecoin.address?.toLowerCase() !== ARC_TESTNET_GATEWAY.usdc.toLowerCase() || x402Cfg.network !== `eip155:${conf.cfg.chainId}`) {
      // The Gateway SDK's own addresses must agree with this network's config, or the buyer would sign for the wrong token.
      x402Off = 'The Gateway settings do not match this network, so x402 payments stay off.'
    } else {
      const gateway = createGatewayAccount({ privateKey: conf.operatorKey, rpcUrl: conf.rpcUrl })
      x402 = createX402Service({
        rail: 'gateway-nanopayments',
        asset: { symbol: 'USDC', decimals: 6 },
        wallet: {
          address: gateway.address,
          evmAddress: gateway.address,
          deposit: (amount) => gateway.deposit(amount),
          balances: async () => {
            const b = await gateway.balances()
            return { wallet: b.wallet, spendable: b.gatewayAvailable, gatewayAvailable: b.gatewayAvailable, gatewayTotal: b.gatewayTotal }
          },
        },
        buyer: new GuardedBuyer({
          signer: privateKeyToAccount(conf.operatorKey),
          policy: { network: x402Cfg.network, usdc: ARC_TESTNET_GATEWAY.usdc, gatewayWallet: ARC_TESTNET_GATEWAY.gatewayWallet, maxPerCall: conf.x402.maxPerCall },
          sessionBudget: conf.x402.sessionBudget,
          allowUnknownSellers: conf.x402.allowUnknownSellers,
          checkSeller: sellerCheckFrom((req) => trust.evaluateSeller(req)),
        }),
        limits,
        allowUnknownSellers: conf.x402.allowUnknownSellers,
        sellerStats,
      })
    }
  } else if (x402Cfg.kind === 'hedera-exact' && conf.cfg.mirrorNodeUrl && conf.cfg.paymentAsset === 'native') {
    // The operator key is an ECDSA key, so its EVM address is also a Hedera account. Find it, and check that the
    // account on the network really is controlled by this key before anything is ever signed for it.
    const operator = privateKeyToAccount(conf.operatorKey).address
    try {
      const accountId = await resolveOperatorAccount({ mirrorUrl: conf.cfg.mirrorNodeUrl, evmAddress: operator, privateKeyHex: conf.operatorKey })
      const scale = rpcValueScale(conf.cfg)
      // JSON-RPC reports HBAR as weibar. Back to tinybar only through the explicit conversion, which refuses a remainder.
      const tinybar = async (): Promise<bigint> => weibarToVaultUnits(await publicClient.getBalance({ address: operator }), scale)
      const reserve = conf.x402.hederaReserve
      x402 = createX402Service({
        rail: 'hedera-exact',
        asset: { symbol: conf.cfg.nativeToken.symbol, decimals: conf.cfg.nativeToken.sdkDecimals ?? 8 },
        reserve,
        wallet: {
          address: accountId,
          evmAddress: operator,
          balances: async () => {
            const held = await tinybar()
            return { wallet: held, spendable: held > reserve ? held - reserve : 0n, gatewayAvailable: null, gatewayTotal: null }
          },
        },
        buyer: new GuardedBuyer({
          rail: hederaRail({
            signer: createHederaSigner({ accountId, privateKeyHex: conf.operatorKey, network: x402Cfg.network }),
            policy: { network: x402Cfg.network, asset: '0.0.0', maxPerCall: conf.x402.maxPerCall },
            balance: tinybar,
            reserve,
            mirrorUrl: conf.cfg.mirrorNodeUrl,
          }),
          sessionBudget: conf.x402.sessionBudget,
          allowUnknownSellers: conf.x402.allowUnknownSellers,
          checkSeller: sellerCheckFrom((req) => trust.evaluateSeller(req)),
        }),
        limits,
        allowUnknownSellers: conf.x402.allowUnknownSellers,
        sellerStats,
      })
    } catch (err) {
      x402Off = `Hedera x402 stays off: ${err instanceof Error ? err.message : 'the buyer account could not be set up'}.`
    }
  } else {
    x402Off = `Payments to other x402 APIs are not available on ${conf.cfg.name}.`
  }

  const server = await startApi({
    x402,
    ...(x402Off ? { x402Off } : {}),
    trust,
    trustPolicy: { requireAgent: conf.trust.requireAgent, denyBelow: scoreConfig.verdict.denyBelow, allowAbove: scoreConfig.verdict.allowAbove },
    passports,
    agentId: conf.agentId,
    cfg: conf.cfg,
    vault: conf.target.vault,
    publicClient,
    index,
    adapter,
    agentToken: conf.agentToken,
    reportBlocked,
    reportApproval,
    // Holds requests and what to sign. There is no owner key and no approval token anywhere in this process.
    approvals: new ApprovalBook({ store: new JsonStore<ApprovalsState>(conf.approvalsFile, emptyApprovals), ...conf.approvals }),
    idempotency: new JsonStore<IdempotencyState>(conf.idempotencyFile, () => ({ entries: {} })),
    payRate: conf.payRate,
    host: conf.host,
    port: conf.port,
    logger,
  })
  logger.info('api started', { network: conf.cfg.name, vault: conf.target.vault, port: server.port, payEnabled: adapter !== null })
  process.once('SIGINT', () => void server.close())
  process.once('SIGTERM', () => void server.close())
}

if (process.argv[1]?.endsWith('services/api/src/index.ts')) {
  main().catch((err: unknown) => {
    console.error('api failed to start:', err instanceof Error ? err.message : 'unknown error')
    process.exit(1)
  })
}
