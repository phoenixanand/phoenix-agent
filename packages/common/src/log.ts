// JSON-line logger that redacts registered secrets and URL tokens before anything is written.
export type LogFields = Record<string, unknown>

export interface Logger {
  info(msg: string, fields?: LogFields): void
  warn(msg: string, fields?: LogFields): void
  error(msg: string, fields?: LogFields): void
}

export interface LoggerOptions {
  /** Exact strings to remove from every line (keys, tokens, webhook URLs). Short values are ignored. */
  secrets?: readonly string[]
  sink?: (line: string) => void
  now?: () => Date
}

const URL_SECRET = /([?&](?:_rpc_token|token|key|apikey|api_key|secret)=)[^&\s"']+/gi
const BOT_TOKEN = /(\/bot)\d+:[A-Za-z0-9_-]{20,}/g

export function redact(text: string, secrets: readonly string[]): string {
  let out = text.replace(URL_SECRET, '$1[redacted]').replace(BOT_TOKEN, '$1[redacted]')
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join('[redacted]')
  }
  return out
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const secrets = options.secrets ?? []
  const sink = options.sink ?? ((line: string) => console.log(line))
  const now = options.now ?? (() => new Date())
  const write = (level: string, msg: string, fields?: LogFields) => {
    let line: string
    try {
      line = JSON.stringify({ t: now().toISOString(), level, msg, ...fields }, (_k, v: unknown) =>
        typeof v === 'bigint' ? v.toString() : v instanceof Error ? v.message : v,
      )
    } catch {
      line = JSON.stringify({ t: now().toISOString(), level, msg })
    }
    sink(redact(line, secrets))
  }
  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  }
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
