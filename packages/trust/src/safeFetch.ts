// Fetches an agent's registration file from the URI stored in the registry.
//
// The URI is chosen by whoever registered the agent, so it is untrusted input. It could point at a
// private network address, a huge file, a slow server or a script. This module only ever returns
// plain text fields, never HTML, and refuses anything that could reach an internal address.
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export class UnsafeUriError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeUriError'
  }
}

export interface FetchLimits {
  timeoutMs: number
  maxBytes: number
  maxRedirects: number
}

export const DEFAULT_LIMITS: FetchLimits = { timeoutMs: 5000, maxBytes: 64 * 1024, maxRedirects: 3 }
export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/'

export interface SafeFetchDeps {
  fetch?: typeof fetch
  /** Every address a host name points to. Injected in tests. */
  resolve?: (hostname: string) => Promise<string[]>
  /** An https URL ending in "/ipfs/". */
  ipfsGateway?: string
  limits?: Partial<FetchLimits>
}

export interface RegistrationCard {
  name: string | null
  description: string | null
  /** Shown as text only, never loaded. Null unless it is an https or ipfs address. */
  image: string | null
  services: { name: string; endpoint: string }[]
  x402Support: boolean | null
  active: boolean | null
  supportedTrust: string[]
}

// ---- addresses that must never be fetched ----

function ipv4Private(ip: string): boolean {
  const p = ip.split('.').map(Number)
  const [a = 0, b = 0, c = 0] = p
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

function expandIpv6(ip: string): number[] | null {
  let text = ip.toLowerCase().split('%')[0] ?? ''
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (v4?.[1]) {
    const o = v4[1].split('.').map(Number)
    if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    text = text.slice(0, -v4[1].length) + (((o[0] ?? 0) << 8) | (o[1] ?? 0)).toString(16) + ':' + (((o[2] ?? 0) << 8) | (o[3] ?? 0)).toString(16)
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : Number.NaN))
  return nums.length === 8 && nums.every((n) => Number.isInteger(n)) ? nums : null
}

/** True for anything that is not an ordinary public internet address. Unparseable input counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return ipv4Private(ip)
  if (family !== 6) return true
  const g = expandIpv6(ip)
  if (!g) return true
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g
  if (g.every((n) => n === 0)) return true // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true // ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ipv4Private(`${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`) // ::ffff:a.b.c.d
  }
  if (g0 === 0x64 && g1 === 0xff9b) return true // NAT64
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link local
  if ((g0 & 0xff00) === 0xff00) return true // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true // documentation
  return false
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.intranet']

// ---- URI handling ----

export type ParsedUri = { kind: 'https'; url: URL } | { kind: 'data'; json: string }

const MAX_DATA_URI = 128 * 1024

function decodeDataUri(uri: string): string {
  const comma = uri.indexOf(',')
  if (comma < 0) throw new UnsafeUriError('The data address is malformed.')
  const meta = uri.slice(5, comma).toLowerCase()
  const [mime = '', ...flags] = meta.split(';')
  if (mime !== '' && mime !== 'application/json' && mime !== 'text/plain') throw new UnsafeUriError('The data address is not JSON.')
  const body = uri.slice(comma + 1)
  try {
    return flags.includes('base64') ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body)
  } catch {
    throw new UnsafeUriError('The data address could not be decoded.')
  }
}

/** Accepts https, ipfs and data addresses only. Throws UnsafeUriError for everything else. */
export function parseRegistrationUri(uri: string, gateway: string = DEFAULT_IPFS_GATEWAY): ParsedUri {
  const text = uri.trim()
  if (text.length === 0 || text.length > MAX_DATA_URI) throw new UnsafeUriError('The address is empty or too long.')
  if (/^data:/i.test(text)) return { kind: 'data', json: decodeDataUri(text) }

  let target = text
  if (/^ipfs:\/\//i.test(text)) {
    const rest = text.slice(7)
    const cid = rest.split(/[/?#]/)[0] ?? ''
    if (!/^[A-Za-z0-9]{20,100}$/.test(cid)) throw new UnsafeUriError('The ipfs address is not a valid content id.')
    const gw = new URL(gateway)
    if (gw.protocol !== 'https:' || !gw.pathname.endsWith('/ipfs/')) throw new UnsafeUriError('The ipfs gateway must be an https address ending in /ipfs/.')
    target = gw.toString() + rest
  }

  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw new UnsafeUriError('The address is not a valid URL.')
  }
  if (url.protocol !== 'https:') throw new UnsafeUriError('Only https, ipfs and data addresses are allowed.')
  if (url.username || url.password) throw new UnsafeUriError('Addresses with a login are not allowed.')
  if (url.port !== '' && url.port !== '443') throw new UnsafeUriError('Only the standard https port is allowed.')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host) !== 0) throw new UnsafeUriError('Addresses that use a bare IP number are not allowed.')
  if (host === 'localhost' || !host.includes('.') || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new UnsafeUriError('Internal host names are not allowed.')
  }
  return { kind: 'https', url }
}

export const defaultResolve = async (hostname: string): Promise<string[]> => (await lookup(hostname, { all: true })).map((r) => r.address)

/** Throws unless every address the host name points to is public. */
export async function assertPublicHost(url: URL, resolve: (h: string) => Promise<string[]> = defaultResolve): Promise<void> {
  let addresses: string[]
  try {
    addresses = await resolve(url.hostname)
  } catch {
    throw new Error('The host name could not be resolved.')
  }
  if (addresses.length === 0) throw new Error('The host name did not resolve.')
  if (addresses.some(isPrivateAddress)) throw new UnsafeUriError('That address points to a private or internal network.')
}

export async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > maxBytes) throw new UnsafeUriError('The file is too large.')
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new UnsafeUriError('The file is too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Returns the parsed JSON of the registration file. Throws UnsafeUriError for a refused address or file. */
export async function fetchRegistrationJson(uri: string, deps: SafeFetchDeps = {}): Promise<unknown> {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits }
  const doFetch = deps.fetch ?? fetch
  const resolve = deps.resolve ?? defaultResolve
  const parsed = parseRegistrationUri(uri, deps.ipfsGateway)

  let text: string
  if (parsed.kind === 'data') {
    if (parsed.json.length > limits.maxBytes) throw new UnsafeUriError('The file is too large.')
    text = parsed.json
  } else {
    const signal = AbortSignal.timeout(limits.timeoutMs)
    let url = parsed.url
    let res: Response | null = null
    for (let hop = 0; hop <= limits.maxRedirects; hop++) {
      await assertPublicHost(url, resolve)
      res = await doFetch(url, { redirect: 'manual', signal, headers: { accept: 'application/json, text/plain;q=0.8' } })
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get('location')
        await res.body?.cancel()
        if (!next || hop === limits.maxRedirects) throw new UnsafeUriError('Too many redirects.')
        const target = parseRegistrationUri(new URL(next, url).toString(), deps.ipfsGateway)
        if (target.kind !== 'https') throw new UnsafeUriError('A redirect led somewhere that is not allowed.')
        url = target.url
        continue
      }
      break
    }
    if (!res || !res.ok) throw new Error(`The file could not be loaded (HTTP ${res?.status ?? 'none'}).`)
    const type = (res.headers.get('content-type') ?? '').toLowerCase()
    if (type && !/json|text\/plain|octet-stream/.test(type)) {
      await res.body?.cancel()
      throw new UnsafeUriError('The file is not JSON.')
    }
    text = await readCapped(res, limits.maxBytes)
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new UnsafeUriError('The file is not valid JSON.')
  }
}

// ---- reduce an untrusted file to plain text fields ----

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
  return clean.length === 0 ? null : clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/** Keeps only known fields, as plain text with fixed lengths. Never trust or render anything else. */
export function toCard(raw: unknown): RegistrationCard {
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const image = text(o.image, 300)
  const services = (Array.isArray(o.services) ? o.services : [])
    .slice(0, 10)
    .flatMap((s) => {
      const r = s !== null && typeof s === 'object' ? (s as Record<string, unknown>) : {}
      const name = text(r.name, 40)
      const endpoint = text(r.endpoint, 200)
      return name && endpoint ? [{ name, endpoint }] : []
    })
  const trust = (Array.isArray(o.supportedTrust) ? o.supportedTrust : []).slice(0, 10).flatMap((t) => {
    const v = text(t, 40)
    return v ? [v] : []
  })
  return {
    name: text(o.name, 100),
    description: text(o.description, 500),
    image: image && /^(https:\/\/|ipfs:\/\/)/i.test(image) ? image : null,
    services,
    x402Support: typeof o.x402Support === 'boolean' ? o.x402Support : null,
    active: typeof o.active === 'boolean' ? o.active : null,
    supportedTrust: trust,
  }
}
