import { useQuery } from '@tanstack/react-query'

// Shapes of the API's JSON answers (services/api). Amounts are integer strings in the vault's own unit.

export interface Units {
  decimals: number
  symbol: string
}

export interface ApiConfig {
  network: { name: string; chainId: number; explorerUrl: string | null; faucetUrl: string | null; nativeSymbol: string }
  vault: string
  vaultUrl: string | null
  paymentAsset: 'stablecoin' | 'native'
  units: Units
  capabilities: Record<string, boolean>
  /** The agent id registered for this vault's operator, when the owner set one. */
  agentId: string | null
  /** How the API rates payments: the score floor and comfort level, and whether an agent is required. */
  trust: { enforced: boolean; requireAgent: boolean; denyBelow: number; allowAbove: number }
  /** True when this server holds payments for the owner to approve. */
  approvals: boolean
  /** True when the agent can pay other x402 APIs from a Gateway balance. */
  x402: boolean
}

export type KyaStatus = 'verified' | 'unregistered' | 'no_wallet' | 'wallet_mismatch'

export interface RegistrationCard {
  name: string | null
  description: string | null
  image: string | null
  services: { name: string; endpoint: string }[]
  x402Support: boolean | null
  active: boolean | null
  supportedTrust: string[]
}

export type RegistrationOutcome =
  | { status: 'none' }
  | { status: 'ok'; card: RegistrationCard }
  | { status: 'rejected'; reason: string }
  | { status: 'unavailable'; reason: string }

export type Confidence = 'none' | 'low' | 'medium' | 'high'

export interface ScoreView {
  version: number
  score: number
  confidence: Confidence
  components: { quality: number; confidence: number; age: number; validation: number }
  counted: { reviewers: number; feedback: number; validators: number }
  tagsRead: string[]
  ignored: { fromOwnerOrWallet: number; notTrusted: number; unrecognized: number }
  reasons: string[]
}

export type ReputationView =
  | { status: 'none' }
  | { status: 'ok'; result: ScoreView }
  | { status: 'unavailable'; reason: string }

export interface VerdictReason {
  code: string
  level: 'info' | 'warn' | 'deny'
  message: string
}

export interface VerdictRecordView {
  at: string
  requestId: string
  to: string
  amount: string
  category: string
  payeeAgentId: string | null
  level: 'ALLOW' | 'WARN' | 'DENY'
  score: number | null
  reasons: VerdictReason[]
}

export interface PassportView {
  agentId: string
  agentRegistry: string
  exists: boolean
  owner: string | null
  agentWallet: string | null
  agentURI: string | null
  operator: string
  kya: { status: KyaStatus; verified: boolean; reason: string }
  registration: RegistrationOutcome
  reputation: ReputationView
}

export interface WindowState {
  kind: 'hourly' | 'daily' | 'category'
  category: string | null
  cap: string
  spent: string
  active: boolean
  start: number | null
  resetsAt: number | null
  percent: number
}

export interface FreezeEvent {
  kind: 'frozen' | 'unfrozen'
  by: string
  txHash: string
  timestamp: number
  explorerUrl: string | null
}

export interface VaultView {
  vault: string
  frozen: boolean
  owner: string
  operator: string
  guardian: string
  ceiling: string
  sessionExpiry: number
  sessionActive: boolean
  balance: string
  asOf: number
  hourly: WindowState
  daily: WindowState
  categories: WindowState[]
  units: Units
  lastFreezeEvent: FreezeEvent | null
}

export interface PaymentRow {
  txHash: string
  blockNumber: string
  timestamp: number
  to: string
  category: string
  amount: string
  approved: boolean
  amountText: string
  explorerUrl: string | null
}

export interface PaymentsView {
  payments: PaymentRow[]
  indexedTo: string | null
}

export interface HealthView {
  ok: boolean
  network: string
  vault: string
  indexedTo: string | null
  head: string | null
  payEnabled: boolean
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** Where this page reads its API: one base per network. Set by the network switch before any request is made. */
let apiBase = '/api'
export const setApiBase = (base: string) => {
  apiBase = base
}

async function getJson<T>(path: string): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${apiBase}${path}`, { headers: { accept: 'application/json' } })
  } catch {
    throw new ApiError(0, 'The API did not answer.')
  }
  const isJson = res.headers.get('content-type')?.includes('application/json') === true
  if (!isJson) {
    // The preview proxy answers with an empty error when nothing is listening on the API port.
    throw new ApiError(res.status, 'The API is not running.')
  }
  const body: unknown = await res.json()
  if (!res.ok) {
    const message = (body as { message?: unknown } | null)?.message
    throw new ApiError(res.status, typeof message === 'string' ? message : `The API answered ${res.status}.`)
  }
  return body as T
}

export type ApprovalStatus = 'pending' | 'executing' | 'executed' | 'rejected' | 'expired'

/** What a wallet signs, with every number as a decimal string so it can travel as JSON. */
export interface TypedDataView {
  domain: { name: string; version: string; chainId: number; verifyingContract: string }
  types: Record<string, { name: string; type: string }[]>
  primaryType: string
  message: Record<string, string>
}

export interface ApprovalView {
  id: string
  requestId: string
  status: ApprovalStatus
  to: string
  amount: string
  amountText: string
  category: string
  payeeAgentId: string | null
  reasons: ('above_ceiling' | 'verdict_warn')[]
  verdict: { level: string; score: number | null; reasons: VerdictReason[] } | null
  operator: string
  nonce: string
  deadline: number
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  txHash: string | null
  explorerUrl: string | null
  failure: string | null
  /** Present only while the request is open. */
  approve?: TypedDataView
  reject?: TypedDataView
}

export const POLL_MS = 10_000

export const useApiConfig = () =>
  useQuery({
    queryKey: ['config'],
    queryFn: () => getJson<ApiConfig>('/config'),
    retry: 1,
    staleTime: Infinity,
    // An API started before the trust check existed does not send these. Treat that as "check off".
    select: (c): ApiConfig => ({ ...c, trust: c.trust ?? { enforced: false, requireAgent: false, denyBelow: 0, allowAbove: 0 }, approvals: c.approvals ?? false, x402: c.x402 ?? false }),
  })

export const useVault = () =>
  useQuery({ queryKey: ['vault'], queryFn: () => getJson<VaultView>('/vault'), refetchInterval: POLL_MS, retry: 1 })

export const usePayments = () =>
  useQuery({ queryKey: ['payments'], queryFn: () => getJson<PaymentsView>('/payments?limit=50'), refetchInterval: POLL_MS, retry: 1 })

export const useHealth = () =>
  useQuery({ queryKey: ['health'], queryFn: () => getJson<HealthView>('/health'), refetchInterval: POLL_MS, retry: 1 })

/** One agent's passport. Only runs once an id has been entered; the API rate limits and caches it. */
export const usePassport = (agentId: string | null) =>
  useQuery({
    queryKey: ['passport', agentId],
    queryFn: () => getJson<PassportView>(`/agents/${agentId ?? ''}`),
    enabled: agentId !== null,
    retry: false,
    staleTime: 60_000,
  })

/** The most recent payment checks the API made, newest first. */
export const useVerdicts = () =>
  useQuery({ queryKey: ['verdicts'], queryFn: () => getJson<{ verdicts: VerdictRecordView[] }>('/verdicts'), refetchInterval: POLL_MS, retry: 1 })

/** Payments waiting for the owner, newest first. A 404 means this server has approvals switched off. */
export const useApprovals = () =>
  useQuery({
    queryKey: ['approvals'],
    queryFn: () => getJson<{ approvals: ApprovalView[] }>('/approvals'),
    refetchInterval: 5_000,
    retry: (count, err) => !(err instanceof ApiError && err.status === 404) && count < 1,
  })

/** POST JSON and hand back the status and body as they came, so the caller can show the vault's own reason. */
export async function postJson(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response
  try {
    res = await fetch(`${apiBase}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) })
  } catch {
    throw new ApiError(0, 'The API did not answer.')
  }
  if (res.headers.get('content-type')?.includes('application/json') !== true) throw new ApiError(res.status, 'The API is not running.')
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

export interface X402Call {
  at: string
  host: string
  path: string
  outcome: 'free' | 'paid' | 'refused'
  amount: string | null
  payTo: string | null
  code: string | null
  message: string | null
  sellerAgentId: string | null
}

export interface X402Sale {
  at: string
  payer: string
  amount: string
  network: string
  transaction: string | null
  agentId: string
}

export interface X402Asset {
  symbol: string
  decimals: number
}

export type X402View =
  | { enabled: false; reason: string }
  | {
      enabled: true
      rail: 'gateway-nanopayments' | 'hedera-exact'
      asset: X402Asset
      network: string | null
      /** How the buyer account is named on its network: an address on Arc, 0.0.x on Hedera. */
      buyer: string
      buyerEvm: string
      /** Base units of the asset (USDC micro-units, or tinybar) as decimal strings. */
      wallet: string
      spendable: string
      gatewayAvailable: string | null
      gatewayTotal: string | null
      reserve: string
      spent: string
      remaining: string
      limits: { maxPerCall: string; sessionBudget: string; maxDeposit: string }
      text: { wallet: string; spendable: string; gatewayAvailable: string | null; spent: string; remaining: string; maxPerCall: string; sessionBudget: string; reserve: string }
      allowUnknownSellers: boolean
      calls: X402Call[]
      seller: { price: string; asset?: X402Asset; count: number; total: string; recent: X402Sale[] } | null
      balancesStale: boolean
      float: { category: string; buyerAllowed: boolean | null; categorySet: boolean | null }
    }

/** The agent's x402 spending and the paid check's earnings. */
export const useX402 = () => useQuery({ queryKey: ['x402'], queryFn: () => getJson<X402View>('/x402'), refetchInterval: 15_000, retry: 1 })
