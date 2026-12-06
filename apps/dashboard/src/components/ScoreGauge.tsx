import { Gauge } from 'lucide-react'
import type { ApiConfig, ReputationView, ScoreView } from '../lib/api'

const PARTS: { key: keyof ScoreView['components']; label: string; max: (w: ScoreView['components']) => number }[] = [
  { key: 'quality', label: 'Review quality', max: () => 600 },
  { key: 'confidence', label: 'Number of good reviews', max: () => 150 },
  { key: 'age', label: 'Time registered', max: () => 100 },
  { key: 'validation', label: 'Independent validators', max: () => 150 },
]

const CONFIDENCE: Record<ScoreView['confidence'], string> = {
  none: 'No independent reviews yet',
  low: 'Low confidence (1 to 2 reviewers)',
  medium: 'Medium confidence (3 to 9 reviewers)',
  high: 'High confidence (10 or more reviewers)',
}

/** What the score alone would mean for a payment: refuse, hold for review, or allow. */
function band(score: number, denyBelow: number, allowAbove: number): { label: string; tone: string } {
  if (score < denyBelow) return { label: 'Payments would be refused', tone: 'text-danger' }
  if (score < allowAbove) return { label: 'Payments would be held for review', tone: 'text-ink-2' }
  return { label: 'Payments would be allowed', tone: 'text-success' }
}

function Bar({ score, denyBelow, allowAbove }: { score: number; denyBelow: number; allowAbove: number }) {
  const d = Math.min(100, (denyBelow / 1000) * 100)
  const a = Math.min(100, (allowAbove / 1000) * 100)
  const at = Math.min(100, Math.max(0, score / 10))
  return (
    <div className="relative mt-3 h-3 w-full" role="img" aria-label={`Score ${score} out of 1000`}>
      <div
        className="absolute inset-0 rounded-full"
        style={{
          background: `linear-gradient(90deg, var(--danger) 0 ${d}%, var(--surface-strong) ${d}% ${a}%, var(--success) ${a}% 100%)`,
          opacity: 0.55,
        }}
      />
      <div
        className="absolute top-1/2 h-5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink shadow"
        style={{ left: `${at}%` }}
      />
    </div>
  )
}

export function ScoreGauge({ reputation, api }: { reputation: ReputationView; api: ApiConfig }) {
  const { denyBelow, allowAbove } = api.trust
  if (reputation.status === 'none') return null
  if (reputation.status === 'unavailable') {
    return (
      <p className="mt-4 rounded-xl bg-surface-strong px-3 py-2 text-sm text-muted">Reputation score not available: {reputation.reason}</p>
    )
  }
  const r = reputation.result
  const verdict = denyBelow > 0 || allowAbove > 0 ? band(r.score, denyBelow, allowAbove) : null
  return (
    <div className="mt-4 rounded-xl bg-surface-strong p-4">
      <p className="label flex items-center gap-2">
        <Gauge className="h-3.5 w-3.5" aria-hidden />
        Reputation score
      </p>
      <div className="mt-2 flex items-baseline gap-2">
        <span className="display text-4xl font-semibold tabular-nums">{r.score}</span>
        <span className="text-sm text-muted tabular-nums">of 1000</span>
      </div>
      <Bar score={r.score} denyBelow={denyBelow} allowAbove={allowAbove} />
      <div className="mt-2 flex justify-between text-xs text-subtle tabular-nums">
        <span>0</span>
        {denyBelow > 0 && <span>{denyBelow}</span>}
        {allowAbove > 0 && <span>{allowAbove}</span>}
        <span>1000</span>
      </div>
      {verdict && <p className={`mt-2 text-sm font-medium ${verdict.tone}`}>{verdict.label}, on score alone.</p>}
      <p className="mt-1 text-sm text-muted">{CONFIDENCE[r.confidence]}</p>

      <ul className="mt-3 space-y-1.5 border-t border-line pt-3">
        {PARTS.map((p) => (
          <li key={p.key} className="flex items-center justify-between gap-3 text-sm">
            <span className="text-muted">{p.label}</span>
            <span className="text-ink-2 tabular-nums">
              {Math.round(r.components[p.key])} <span className="text-subtle">/ {p.max(r.components)}</span>
            </span>
          </li>
        ))}
      </ul>

      <ul className="mt-3 list-disc space-y-1 border-t border-line pl-5 pt-3 text-sm text-muted marker:text-subtle">
        {r.reasons.map((reason) => (
          <li key={reason} className="text-pretty">
            {reason}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-subtle text-pretty">
        Method version {r.version}. Reads feedback tagged {r.tagsRead.join(', ')}. The registries can be upgraded by their admins, so treat
        the score as one signal.
      </p>
    </div>
  )
}
