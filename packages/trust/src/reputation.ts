import { encodeFunctionData, parseAbi, parseAbiItem, zeroHash, type Address, type PublicClient } from 'viem'
import { identityAbi, isRevert, type IdentityRecord } from './erc8004'
import { computeScore, type FeedbackItem, type ScoreInput, type ScoreResult, type ValidationItem } from './score'
import { SCORE_CONFIG_V1, type ScoreConfig } from './scoreConfig'

// Reads the ERC-8004 reputation and validation registries and turns them into a ScoreInput.
// Every read goes to a public node, so the work is bounded: a capped number of reviewers, a capped
// log window, and capped parallel requests.

export const reputationAbi = parseAbi([
  'function getClients(uint256 agentId) view returns (address[])',
  'function readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked) view returns (address[] clients, uint64[] feedbackIndexes, int128[] values, uint8[] valueDecimals, string[] tag1s, string[] tag2s, bool[] revokedStatuses)',
])
const newFeedbackEvent = parseAbiItem(
  'event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
)
export const validationAbi = parseAbi([
  'function getAgentValidations(uint256 agentId) view returns (bytes32[])',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
])

export interface ReputationSources {
  client: PublicClient
  identity: Address
  reputation: Address
  validation: Address
  /** Largest block span one eth_getLogs call may cover. */
  maxLogRange: number
}

export interface ScoreReadOptions {
  config?: ScoreConfig
  /** When set, only these reviewers count. */
  trustedClients?: Address[] | null
}

const CLIENTS_PER_CALL = 25
const MAX_LOG_CHUNKS = 60
const LOG_PARALLEL = 4
const SEARCH_WIDTH = 6
const RANGE_ERROR = /range|exceed|limit|too many|response size|too large/i

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

// ---- when was the agent registered? (historical reads, found by halving the block range) ----

const registeredCache = new Map<string, number | null>()

async function registrationTime(src: ReputationSources, agentId: bigint, head: bigint): Promise<number | null> {
  const key = `${src.identity}:${agentId}`
  if (registeredCache.has(key)) return registeredCache.get(key) ?? null
  const data = encodeFunctionData({ abi: identityAbi, functionName: 'ownerOf', args: [agentId] })
  const existsAt = async (block: bigint): Promise<boolean> => {
    try {
      const r = await src.client.call({ to: src.identity, data, blockNumber: block })
      return r.data !== undefined && r.data !== '0x'
    } catch (err) {
      if (isRevert(err)) return false
      throw err
    }
  }
  try {
    let lo = 0n
    let hi = head
    if (await existsAt(lo)) {
      hi = lo
    } else {
      // Invariant: the agent does not exist at `lo` and does exist at `hi`. Each round tests a few
      // points at once, so a 76 million block chain takes about ten rounds instead of twenty-seven.
      while (hi - lo > 1n) {
        const step = (hi - lo) / BigInt(SEARCH_WIDTH)
        let points: bigint[] = []
        for (let i = 1; i < SEARCH_WIDTH; i++) {
          const p = lo + step * BigInt(i)
          if (p > lo && p < hi) points.push(p)
        }
        if (points.length === 0) points = [(lo + hi) / 2n]
        const found = await Promise.all(points.map(existsAt))
        let nextLo = lo
        let nextHi = hi
        for (let i = 0; i < points.length; i++) {
          if (found[i]) {
            nextHi = points[i]
            break
          }
          nextLo = points[i]
        }
        lo = nextLo
        hi = nextHi
      }
    }
    const block = await src.client.getBlock({ blockNumber: hi })
    const at = Number(block.timestamp)
    registeredCache.set(key, at) // a registration time never changes, so it is kept
    return at
  } catch {
    return null
  }
}

// ---- when was each feedback posted? (recent logs only) ----

async function logsAdaptive(src: ReputationSources, agentId: bigint, from: bigint, to: bigint): Promise<{ client: string; index: bigint; block: bigint }[]> {
  try {
    const logs = await src.client.getLogs({ address: src.reputation, event: newFeedbackEvent, args: { agentId }, fromBlock: from, toBlock: to })
    return logs.flatMap((l) =>
      l.blockNumber === null || l.args.clientAddress === undefined || l.args.feedbackIndex === undefined
        ? []
        : [{ client: l.args.clientAddress.toLowerCase(), index: l.args.feedbackIndex, block: l.blockNumber }],
    )
  } catch (err) {
    if (to > from && err instanceof Error && RANGE_ERROR.test(err.message)) {
      const mid = (from + to) / 2n
      const [a, b] = await Promise.all([logsAdaptive(src, agentId, from, mid), logsAdaptive(src, agentId, mid + 1n, to)])
      return [...a, ...b]
    }
    throw err
  }
}

async function postedTimes(
  src: ReputationSources,
  agentId: bigint,
  head: bigint,
  headBlock: { timestamp: bigint },
  cfg: ScoreConfig,
): Promise<Map<string, number> | null> {
  try {
    const refN = head > 20_000n ? head - 20_000n : 0n
    const refBlock = await src.client.getBlock({ blockNumber: refN })
    const span = Number(head - refN)
    const seconds = Number(headBlock.timestamp - refBlock.timestamp)
    if (span <= 0 || seconds <= 0) return null
    const perBlock = seconds / span
    const wantBlocks = BigInt(Math.ceil((cfg.recency.windowHours * 3600) / perBlock))
    const cap = BigInt(MAX_LOG_CHUNKS) * BigInt(src.maxLogRange)
    const windowBlocks = wantBlocks > cap ? cap : wantBlocks
    const start = head > windowBlocks ? head - windowBlocks : 0n
    const ranges: [bigint, bigint][] = []
    for (let from = start; from <= head; from += BigInt(src.maxLogRange)) {
      const to = from + BigInt(src.maxLogRange) - 1n > head ? head : from + BigInt(src.maxLogRange) - 1n
      ranges.push([from, to])
    }
    const found = (await mapLimit(ranges, LOG_PARALLEL, ([from, to]) => logsAdaptive(src, agentId, from, to))).flat()
    const times = new Map<string, number>()
    for (const f of found) times.set(`${f.client}:${f.index}`, Math.round(Number(headBlock.timestamp) - Number(head - f.block) * perBlock))
    return times
  } catch {
    return null
  }
}

// ---- the inputs ----

export async function readScoreInput(src: ReputationSources, identity: IdentityRecord, o: ScoreReadOptions): Promise<ScoreInput> {
  const cfg = o.config ?? SCORE_CONFIG_V1
  const agentId = identity.agentId
  const head = await src.client.getBlockNumber({ cacheTime: 0 })
  // "Now" is the chain's own clock, the same clock the feedback times are measured against.
  const headBlock = await src.client.getBlock({ blockNumber: head })
  const trusted = o.trustedClients ? new Set(o.trustedClients.map((a) => a.toLowerCase())) : null

  // Reviewers: the most recent ones, read a few at a time because one huge call can run out of gas.
  const all = await src.client.readContract({ address: src.reputation, abi: reputationAbi, functionName: 'getClients', args: [agentId] })
  const clients = (trusted ? all.filter((c) => trusted.has(c.toLowerCase())) : [...all]).slice(-cfg.maxClients)
  const chunks: Address[][] = []
  for (let i = 0; i < clients.length; i += CLIENTS_PER_CALL) chunks.push(clients.slice(i, i + CLIENTS_PER_CALL))

  const [pages, times, registeredAt, validations] = await Promise.all([
    mapLimit(chunks, 4, (chunk) =>
      src.client.readContract({ address: src.reputation, abi: reputationAbi, functionName: 'readAllFeedback', args: [agentId, chunk, '', '', false] }),
    ),
    postedTimes(src, agentId, head, headBlock, cfg),
    registrationTime(src, agentId, head),
    readValidations(src, agentId, cfg),
  ])

  const feedback: FeedbackItem[] = []
  let unrecognized = 0
  for (const [addrs, indexes, values, decimals, tag1s, , revoked] of pages) {
    addrs.forEach((client, i) => {
      if (revoked[i]) return
      const kind = Object.prototype.hasOwnProperty.call(cfg.acceptedTags, tag1s[i] ?? '') ? cfg.acceptedTags[tag1s[i]] : undefined
      if (kind === undefined) {
        unrecognized += 1
        return
      }
      const human = Number(values[i] ?? 0n) / Math.pow(10, decimals[i] ?? 0)
      const rating = kind === 'percent' ? human / 100 : human
      feedback.push({ client, rating, at: times?.get(`${client.toLowerCase()}:${indexes[i]}`) ?? null })
    })
  }

  return {
    now: Number(headBlock.timestamp),
    feedback,
    validations,
    registeredAt,
    excluded: [identity.owner, identity.agentWallet].filter((a): a is Address => a !== null),
    trustedClients: o.trustedClients ?? null,
    unrecognized,
    recencyKnown: times !== null,
  }
}

async function readValidations(src: ReputationSources, agentId: bigint, cfg: ScoreConfig): Promise<ValidationItem[]> {
  const hashes = await src.client.readContract({ address: src.validation, abi: validationAbi, functionName: 'getAgentValidations', args: [agentId] })
  const recent = hashes.slice(-cfg.maxValidations)
  const statuses = await mapLimit([...recent], 6, (hash) =>
    src.client.readContract({ address: src.validation, abi: validationAbi, functionName: 'getValidationStatus', args: [hash] }),
  )
  // The registry does not say whether a validator has answered. A zero answer with no hash is a pending request.
  return statuses.flatMap(([validator, , response, responseHash]) =>
    response === 0 && responseHash === zeroHash ? [] : [{ validator, response }],
  )
}

/** Reads everything and scores it. Throws if the registries cannot be read, so callers can fail closed. */
export async function readReputation(src: ReputationSources, identity: IdentityRecord, o: ScoreReadOptions): Promise<ScoreResult> {
  return computeScore(await readScoreInput(src, identity, o), o.config ?? SCORE_CONFIG_V1)
}
