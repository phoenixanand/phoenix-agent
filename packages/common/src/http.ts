import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import type { Logger } from './log'

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export interface RequestCtx {
  method: string
  path: string
  query: URLSearchParams
  headers: IncomingHttpHeaders
  body: unknown
  ip: string
  /** Values of ":name" segments in the matched route, for example "GET /agents/:agentId". */
  params: Record<string, string>
}
export interface HttpResult {
  status: number
  body: unknown
  headers?: Record<string, string>
}
export type Handler = (ctx: RequestCtx) => Promise<HttpResult> | HttpResult
/** Keys look like "GET /health". */
export type Routes = Record<string, Handler>

export interface JsonServerOptions {
  host?: string
  port: number
  routes: Routes
  logger: Logger
  maxBodyBytes?: number
}
export interface RunningServer {
  port: number
  close(): Promise<void>
}

const digest = (value: string) => createHash('sha256').update(value).digest()

/** Constant-time check of an `Authorization: Bearer <token>` header. Fails closed when no token is configured. */
export function bearerMatches(headers: IncomingHttpHeaders, expected: string | undefined): boolean {
  if (!expected) return false
  const header = headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  return timingSafeEqual(digest(header.slice(7).trim()), digest(expected))
}

/** Finds the handler for a request: an exact "METHOD /path" first, then routes with ":name" segments. */
export function matchRoute(routes: Routes, method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
  const exact = routes[`${method} ${pathname}`]
  if (exact) return { handler: exact, params: {} }
  const parts = pathname.split('/')
  for (const [key, handler] of Object.entries(routes)) {
    const space = key.indexOf(' ')
    if (key.slice(0, space) !== method || !key.includes(':')) continue
    const pattern = key.slice(space + 1).split('/')
    if (pattern.length !== parts.length) continue
    const params: Record<string, string> = {}
    const ok = pattern.every((seg, i) => {
      const part = parts[i] ?? ''
      if (!seg.startsWith(':')) return seg === part
      if (part === '') return false
      try {
        params[seg.slice(1)] = decodeURIComponent(part)
      } catch {
        return false
      }
      return true
    })
    if (ok) return { handler, params }
  }
  return null
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > maxBytes) throw new HttpError(413, 'body_too_large', 'request body is too large')
    chunks.push(buf)
  }
  if (size === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'invalid_json', 'request body must be valid JSON')
  }
}

export function startJsonServer(options: JsonServerOptions): Promise<RunningServer> {
  const { routes, logger } = options
  const maxBody = options.maxBodyBytes ?? 8 * 1024

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown, extra?: Record<string, string>) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...extra,
      })
      res.end(JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)))
    }
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const method = (req.method ?? 'GET').toUpperCase()
        const matched = matchRoute(routes, method, url.pathname)
        if (!matched) throw new HttpError(404, 'not_found', 'not found')
        const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req, maxBody)
        const result = await matched.handler({
          params: matched.params,
          method,
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body,
          ip: req.socket.remoteAddress ?? 'unknown',
        })
        send(result.status, result.body, result.headers)
      } catch (err) {
        if (err instanceof HttpError) {
          send(err.status, { error: err.code, message: err.message }, err.headers)
        } else {
          logger.error('unhandled request error', { error: err instanceof Error ? err.message : 'unknown' })
          send(500, { error: 'internal', message: 'internal error' })
        }
      }
    })()
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host ?? '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : options.port
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
            server.closeAllConnections()
          }),
      })
    })
  })
}
