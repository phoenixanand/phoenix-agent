import type { Alert, Channel } from './types'

const TIMEOUT_MS = 10_000
const ICON: Record<Alert['severity'], string> = { info: 'INFO', warning: 'WARNING', critical: 'CRITICAL' }

/** Plain text, no markup, so text that came from chain data cannot format or mention anyone. */
export function formatAlert(alert: Alert): string {
  const lines = [`[${ICON[alert.severity]}] ${alert.title}`, alert.body]
  for (const [label, value] of Object.entries(alert.fields)) lines.push(`${label}: ${value}`)
  if (alert.link) lines.push(alert.link)
  return lines.join('\n').slice(0, 1800)
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>

async function postJson(fetchFn: Fetch, url: string, body: unknown, what: string): Promise<void> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  // The URL carries the secret, so errors name the channel and status only.
  if (!res.ok) throw new Error(`${what} responded with HTTP ${res.status}`)
}

export class TelegramChannel implements Channel {
  readonly name = 'telegram'
  constructor(
    private readonly opts: { token: string; chatId: string; apiBase?: string; fetch?: Fetch },
  ) {}
  async send(alert: Alert): Promise<void> {
    const base = this.opts.apiBase ?? 'https://api.telegram.org'
    await postJson(
      this.opts.fetch ?? fetch,
      `${base}/bot${this.opts.token}/sendMessage`,
      { chat_id: this.opts.chatId, text: formatAlert(alert), disable_web_page_preview: true },
      'telegram',
    )
  }
}

export class DiscordChannel implements Channel {
  readonly name = 'discord'
  constructor(private readonly opts: { webhookUrl: string; fetch?: Fetch }) {}
  async send(alert: Alert): Promise<void> {
    await postJson(
      this.opts.fetch ?? fetch,
      this.opts.webhookUrl,
      // No mentions allowed: chain data in the text must never ping a role or everyone.
      { content: formatAlert(alert), allowed_mentions: { parse: [] } },
      'discord',
    )
  }
}

export interface MailTransport {
  sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>
}

export class EmailChannel implements Channel {
  readonly name = 'email'
  constructor(private readonly opts: { transport: MailTransport; from: string; to: string }) {}
  async send(alert: Alert): Promise<void> {
    await this.opts.transport.sendMail({
      from: this.opts.from,
      to: this.opts.to,
      subject: `[Phoenix ${ICON[alert.severity]}] ${alert.title}`.slice(0, 200),
      text: formatAlert(alert),
    })
  }
}

/** Always on, so an alert is never lost just because no outside channel is set up. */
export class LogChannel implements Channel {
  readonly name = 'log'
  constructor(private readonly write: (line: string) => void) {}
  send(alert: Alert): Promise<void> {
    this.write(formatAlert(alert).replace(/\n/g, ' | '))
    return Promise.resolve()
  }
}
