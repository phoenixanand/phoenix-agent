import { Flame, Loader2, PlugZap } from 'lucide-react'
import { choiceInfo, useNetworkChoice } from '../lib/choice'
import { NetworkSwitch } from './NetworkSwitch'

export function Loading() {
  const { choice } = useNetworkChoice()
  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <div className="flex flex-col items-center gap-4">
        <NetworkSwitch />
        <div className="flex items-center gap-3 text-muted" role="status">
          <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
          <span>Connecting to the {choiceInfo(choice).label} vault API</span>
        </div>
      </div>
    </main>
  )
}

export function ApiDown({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { choice } = useNetworkChoice()
  const info = choiceInfo(choice)
  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <section className="card w-full max-w-md p-8 text-center">
        <div className="mb-6 flex justify-center">
          <NetworkSwitch />
        </div>
        <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full bg-surface-strong text-accent">
          <PlugZap className="h-6 w-6" aria-hidden />
        </div>
        <h1 className="display text-2xl font-semibold text-balance">Can't reach the {info.label} vault API</h1>
        <p className="mt-2 text-pretty text-muted">{message}</p>
        <p className="mt-2 text-pretty text-sm text-subtle">
          Start it from the project folder with <span className="mono text-ink-2">{info.command}</span>, then try again. The other network keeps working.
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-6 inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98]"
        >
          <Flame className="h-4 w-4" aria-hidden />
          Try again
        </button>
      </section>
    </main>
  )
}
