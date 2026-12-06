import { CHOICES, useNetworkChoice } from '../lib/choice'

/** Arc testnet and Hedera testnet side by side. Each has its own API, so choosing one switches every number on the page. */
export function NetworkSwitch() {
  const { choice, choose } = useNetworkChoice()
  return (
    <div role="group" aria-label="Network" className="inline-flex rounded-xl border border-line bg-surface p-1">
      {CHOICES.map((c) => {
        const active = c.id === choice
        return (
          <button
            key={c.id}
            type="button"
            aria-pressed={active}
            onClick={() => choose(c.id)}
            className={`min-h-10 rounded-lg px-3 text-sm font-semibold transition active:scale-[0.98] ${
              active ? 'bg-accent text-bg' : 'text-muted hover:text-ink'
            }`}
          >
            {c.label}
            <span className={`ml-1.5 hidden text-xs font-medium sm:inline ${active ? 'text-bg/70' : 'text-subtle'}`}>{c.asset}</span>
          </button>
        )
      })}
    </div>
  )
}
