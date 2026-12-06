import { useState, type ReactNode } from 'react'
import { ConnectKitButton } from 'connectkit'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useAccount, useSignTypedData, useSwitchChain } from 'wagmi'
import { BadgeCheck, ClipboardCheck, ExternalLink, Loader2, OctagonX, PenLine, TimerOff, X } from 'lucide-react'
import type { Hex } from 'viem'
import { addressUrl, type NetworkConfig } from '@config'
import { postJson, useApprovals, useVault, type ApiConfig, type ApprovalView, type TypedDataView } from '../lib/api'
import { sameAddress, shortAddress, until } from '../lib/format'
import { networkLabel } from '../lib/network'
import { ConfirmDialog } from './ConfirmDialog'

const WHY: Record<string, string> = {
  above_ceiling: 'Above the per-payment limit',
  verdict_warn: 'Flagged by the trust check',
}

const NUMBER_FIELDS = new Set(['amount', 'nonce', 'deadline'])

/** The API sends numbers as strings. A wallet needs real integers for uint256 fields. */
const forWallet = (t: TypedDataView) => ({
  domain: { ...t.domain, verifyingContract: t.domain.verifyingContract as Hex },
  types: t.types,
  primaryType: t.primaryType,
  message: Object.fromEntries(Object.entries(t.message).map(([k, v]) => [k, NUMBER_FIELDS.has(k) ? BigInt(v) : v])),
})

const isRejection = (err: unknown) => {
  const e = err as { code?: number; message?: string; cause?: { code?: number } }
  return e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied/i.test(e?.message ?? '')
}

const explain = (body: Record<string, unknown>): string => {
  const reason = body.reason as { message?: string } | undefined
  if (reason?.message) return reason.message
  if (typeof body.message === 'string') return body.message
  return 'The server did not accept that.'
}

type Pending = { id: string; action: 'approve' | 'reject' }

export function ApprovalsQueue({ api, network }: { api: ApiConfig; network: NetworkConfig }) {
  const queryClient = useQueryClient()
  const approvals = useApprovals()
  const vault = useVault()
  const { address, isConnected, chainId } = useAccount()
  const { switchChainAsync, isPending: switching } = useSwitchChain()
  const { signTypedDataAsync } = useSignTypedData()
  const [busy, setBusy] = useState<Pending | null>(null)
  const [confirm, setConfirm] = useState<ApprovalView | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})

  if (!api.approvals) return null

  const isOwner = sameAddress(address, vault.data?.owner)
  const wrongChain = isConnected && chainId !== network.chainId
  const list = approvals.data?.approvals ?? []
  const open = list.filter((a) => a.status === 'pending' || a.status === 'executing')
  const decided = list.filter((a) => a.status !== 'pending' && a.status !== 'executing').slice(0, 5)

  const refresh = () => {
    for (const key of ['approvals', 'vault', 'payments']) void queryClient.invalidateQueries({ queryKey: [key] })
  }
  const setError = (id: string, message: string | null) =>
    setErrors((prev) => {
      const next = { ...prev }
      if (message) next[id] = message
      else delete next[id]
      return next
    })

  const decide = async (a: ApprovalView, action: 'approve' | 'reject') => {
    const typed = action === 'approve' ? a.approve : a.reject
    if (!typed) return
    setConfirm(null)
    setError(a.id, null)
    setBusy({ id: a.id, action })
    try {
      const signature = await signTypedDataAsync(forWallet(typed) as Parameters<typeof signTypedDataAsync>[0])
      const res = await postJson(`/approvals/${a.id}/${action}`, { signature })
      if (res.status === 200) {
        toast.success(action === 'approve' ? 'Approved and sent.' : 'Rejected. It will not be paid.')
      } else {
        setError(a.id, explain(res.body))
      }
    } catch (err) {
      if (!isRejection(err)) setError(a.id, 'That did not go through. Check your wallet and try again.')
    } finally {
      setBusy(null)
      refresh()
    }
  }

  const switchNetwork = async () => {
    try {
      await switchChainAsync({ chainId: network.chainId })
    } catch {
      toast.error(`Could not switch to ${networkLabel(network)}. Switch it in your wallet.`)
    }
  }

  let access: ReactNode = null
  if (open.length > 0) {
    if (!isConnected) {
      access = (
        <ConnectKitButton.Custom>
          {({ show }) => (
            <button type="button" onClick={show} className="min-h-11 w-full rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98]">
              Connect the owner wallet to decide
            </button>
          )}
        </ConnectKitButton.Custom>
      )
    } else if (!isOwner) {
      access = <p className="text-sm text-muted">The connected wallet is not this vault's owner. Only the owner can approve or reject.</p>
    } else if (wrongChain) {
      access = (
        <button type="button" onClick={() => void switchNetwork()} disabled={switching} className="min-h-11 w-full rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98] disabled:opacity-60">
          {switching ? 'Switching' : `Switch to ${networkLabel(network)}`}
        </button>
      )
    }
  }
  const canDecide = isConnected && isOwner && !wrongChain

  return (
    <section className="card p-6" aria-labelledby="approvals-title">
      <div className="flex items-center justify-between gap-3">
        <h2 id="approvals-title" className="display flex items-center gap-2 text-lg font-semibold">
          <ClipboardCheck className="h-5 w-5 text-accent" aria-hidden />
          Approvals
        </h2>
        {open.length > 0 && <span className="chip bg-accent-soft text-accent">{open.length} waiting</span>}
      </div>

      {approvals.isPending ? (
        <p className="mt-4 text-sm text-subtle">Loading requests.</p>
      ) : approvals.isError ? (
        <p className="mt-4 text-sm text-muted">Could not load approval requests. They will appear here when the API answers.</p>
      ) : open.length === 0 ? (
        <p className="mt-4 text-pretty text-sm text-muted">
          Nothing is waiting for you. When the agent asks to pay more than the per-payment limit, or the trust check flags a payment, it shows up here and you sign to approve or reject it.
        </p>
      ) : (
        <div className="mt-4 space-y-4">
          {access}
          <ul className="space-y-3">
            {open.map((a) => {
              const mine = busy?.id === a.id
              return (
                <li key={a.id} className="rounded-xl border border-line bg-surface-strong/40 p-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="display tabular text-2xl font-semibold">{a.amountText}</p>
                    <p className="text-sm text-subtle">Expires {until(a.deadline)}</p>
                  </div>
                  <p className="mt-1 text-sm text-muted">
                    to{' '}
                    <a href={addressUrl(network, a.to) ?? undefined} target="_blank" rel="noreferrer" className="mono text-ink-2 underline-offset-2 hover:underline">
                      {shortAddress(a.to)}
                    </a>{' '}
                    for "{a.category}"
                  </p>
                  <ul className="mt-3 flex flex-wrap gap-2">
                    {a.reasons.map((r) => (
                      <li key={r} className="chip bg-surface-strong text-ink-2">
                        {WHY[r] ?? r}
                      </li>
                    ))}
                  </ul>
                  {a.verdict && a.verdict.reasons.length > 0 && (
                    <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted">
                      {a.verdict.reasons.slice(0, 3).map((r) => (
                        <li key={r.code}>{r.message}</li>
                      ))}
                    </ul>
                  )}
                  {a.failure && <p className="mt-3 text-sm text-danger">Last try: {a.failure}</p>}
                  {errors[a.id] && (
                    <p role="alert" className="mt-3 text-sm text-danger">
                      {errors[a.id]}
                    </p>
                  )}
                  <div className="mt-4 flex flex-col gap-3 sm:flex-row">
                    <button
                      type="button"
                      onClick={() => setConfirm(a)}
                      disabled={!canDecide || busy !== null}
                      className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98] disabled:opacity-50"
                    >
                      {mine && busy?.action === 'approve' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <PenLine className="h-4 w-4" aria-hidden />}
                      {mine && busy?.action === 'approve' ? 'Confirm in your wallet' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void decide(a, 'reject')}
                      disabled={!canDecide || busy !== null}
                      className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-line px-5 font-semibold text-ink-2 transition hover:bg-surface-strong active:scale-[0.98] disabled:opacity-50"
                    >
                      {mine && busy?.action === 'reject' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <X className="h-4 w-4" aria-hidden />}
                      Reject
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {decided.length > 0 && (
        <div className="mt-6 border-t border-line pt-4">
          <h3 className="text-sm font-medium text-ink-2">Recently decided</h3>
          <ul className="mt-2 divide-y divide-line">
            {decided.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  {a.status === 'executed' ? (
                    <BadgeCheck className="h-4 w-4 shrink-0 text-success" aria-hidden />
                  ) : a.status === 'rejected' ? (
                    <OctagonX className="h-4 w-4 shrink-0 text-danger" aria-hidden />
                  ) : (
                    <TimerOff className="h-4 w-4 shrink-0 text-subtle" aria-hidden />
                  )}
                  <span className="truncate">
                    <span className="tabular font-medium">{a.amountText}</span> <span className="text-muted">to {shortAddress(a.to)}</span>
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2 text-muted">
                  {a.status === 'executed' ? 'Paid' : a.status === 'rejected' ? 'Rejected' : 'Expired'}
                  {a.explorerUrl && (
                    <a href={a.explorerUrl} target="_blank" rel="noreferrer" className="inline-flex h-8 w-8 items-center justify-center rounded-lg hover:bg-surface-strong">
                      <ExternalLink className="h-4 w-4" aria-hidden />
                      <span className="sr-only">View transaction</span>
                    </a>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {confirm && (
        <ConfirmDialog
          title={`Approve paying ${confirm.amountText}?`}
          body={`This lets the agent send ${confirm.amountText} to ${shortAddress(confirm.to)} for "${confirm.category}". Your wallet will ask you to sign. The vault's budgets, allowlist and freeze still apply, and this approval works only once.`}
          confirmLabel="Sign and approve"
          tone="neutral"
          onConfirm={() => void decide(confirm, 'approve')}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  )
}
