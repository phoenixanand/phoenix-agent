import { useEffect, useState, type ReactNode } from 'react'
import { ConnectKitButton } from 'connectkit'
import { useAccount, useSwitchChain, useWaitForTransactionReceipt, useWriteContract } from 'wagmi'
import { Check, ExternalLink, Loader2, Snowflake, Sun } from 'lucide-react'
import type { Hex } from 'viem'
import type { NetworkConfig } from '@config'
import { erc20VaultAbi } from '@phoenix/abis'
import type { VaultView } from '../lib/api'
import { sameAddress } from '../lib/format'
import { explorerTx, networkLabel } from '../lib/network'
import { ConfirmDialog } from './ConfirmDialog'

type Action = 'freeze' | 'unfreeze'

const isRejection = (err: unknown) => {
  const e = err as { code?: number; message?: string; cause?: { code?: number } }
  return e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied/i.test(e?.message ?? '')
}

function friendly(err: unknown): string {
  const m = (err as { shortMessage?: string; message?: string })?.shortMessage ?? (err as Error)?.message ?? ''
  if (/insufficient funds|exceeds balance/i.test(m)) return 'This wallet does not have enough gas. Add test funds and try again.'
  if (/reverted/i.test(m)) return 'The vault refused this change. Check that your wallet is allowed to do it.'
  if (/network|timeout|fetch/i.test(m)) return 'Network trouble. Check your connection and try again.'
  return 'That did not go through. Try again.'
}

export function FreezeControl({
  vault,
  network,
  onDone,
}: {
  vault: VaultView | undefined
  network: NetworkConfig
  onDone: () => void
}) {
  const { address, isConnected, chainId } = useAccount()
  const { switchChainAsync, isPending: switching } = useSwitchChain()
  const { writeContractAsync, isPending: signing, reset } = useWriteContract()
  const [hash, setHash] = useState<Hex | undefined>()
  const [sent, setSent] = useState<Action | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const receipt = useWaitForTransactionReceipt({ hash, chainId: network.chainId })

  useEffect(() => {
    if (receipt.isSuccess) onDone()
  }, [receipt.isSuccess, onDone])

  const action: Action = vault?.frozen ? 'unfreeze' : 'freeze'
  const isOwner = sameAddress(address, vault?.owner)
  const isGuardian = sameAddress(address, vault?.guardian)
  const allowed = action === 'freeze' ? isOwner || isGuardian : isOwner
  const wrongChain = isConnected && chainId !== network.chainId
  const busy = signing || switching || (hash !== undefined && receipt.isLoading)

  const run = async () => {
    if (!vault) return
    setConfirming(false)
    setError(null)
    try {
      const tx = await writeContractAsync({
        address: vault.vault as Hex,
        abi: erc20VaultAbi,
        functionName: action,
        chainId: network.chainId,
      })
      setSent(action)
      setHash(tx)
    } catch (err) {
      reset()
      if (!isRejection(err)) setError(friendly(err))
    }
  }

  const switchNetwork = async () => {
    setError(null)
    try {
      await switchChainAsync({ chainId: network.chainId })
    } catch (err) {
      if (!isRejection(err)) setError(`Could not switch to ${networkLabel(network)}. Switch it in your wallet.`)
    }
  }

  const txLink = hash ? explorerTx(network, hash) : null
  const Icon = action === 'freeze' ? Snowflake : Sun

  let control: ReactNode
  if (!vault) {
    control = <p className="text-sm text-subtle">Waiting for the vault state.</p>
  } else if (!isConnected) {
    control = (
      <ConnectKitButton.Custom>
        {({ show }) => (
          <button
            type="button"
            onClick={show}
            className="min-h-11 w-full rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98]"
          >
            Connect the owner or guardian wallet
          </button>
        )}
      </ConnectKitButton.Custom>
    )
  } else if (wrongChain) {
    control = (
      <button
        type="button"
        onClick={() => void switchNetwork()}
        disabled={switching}
        className="min-h-11 w-full rounded-xl bg-accent px-5 font-semibold text-bg transition hover:bg-accent-hover active:scale-[0.98] disabled:opacity-60"
      >
        {switching ? 'Switching' : `Switch to ${networkLabel(network)}`}
      </button>
    )
  } else if (!allowed) {
    control = (
      <p className="text-sm text-muted">
        {action === 'unfreeze'
          ? 'Only the owner wallet can unfreeze this vault. The connected wallet is not the owner.'
          : 'The connected wallet is not the owner or the guardian, so it cannot freeze this vault.'}
      </p>
    )
  } else {
    control = (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        disabled={busy}
        className={`inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl px-5 font-semibold transition active:scale-[0.98] disabled:opacity-60 ${
          action === 'freeze' ? 'bg-danger text-bg hover:opacity-90' : 'bg-accent text-bg hover:bg-accent-hover'
        }`}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Icon className="h-4 w-4" aria-hidden />}
        {signing ? 'Confirm in your wallet' : busy ? 'Waiting for confirmation' : action === 'freeze' ? 'Freeze vault' : 'Unfreeze vault'}
      </button>
    )
  }

  return (
    <section className="card p-6" aria-labelledby="freeze-title">
      <h2 id="freeze-title" className="label">
        Emergency control
      </h2>
      <p className="mt-2 mb-4 text-pretty text-sm text-muted">
        {vault?.frozen
          ? 'The vault is frozen. The agent cannot pay. Only the owner wallet can unfreeze it.'
          : 'Stop the agent from paying right away. The owner or guardian wallet signs this.'}
      </p>
      {control}

      {error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      )}
      {hash && (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 text-sm text-muted" role="status">
          {receipt.isSuccess ? (
            <>
              <Check className="h-4 w-4 text-success" aria-hidden />
              {sent === 'freeze' ? 'Vault frozen.' : 'Vault unfrozen.'}
            </>
          ) : receipt.isError ? (
            'The transaction could not be confirmed. Check the explorer.'
          ) : (
            'Submitted. Waiting for the network to confirm.'
          )}
          {txLink && (
            <a href={txLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-ink-2 hover:text-accent">
              View transaction
              <ExternalLink className="h-3 w-3" aria-hidden />
            </a>
          )}
        </p>
      )}

      {confirming && (
        <ConfirmDialog
          title={action === 'freeze' ? 'Freeze this vault?' : 'Unfreeze this vault?'}
          body={
            action === 'freeze'
              ? 'The agent will not be able to make any payment until the owner unfreezes the vault. Your wallet will ask you to sign.'
              : 'The agent will be able to pay again, inside the limits. Your wallet will ask you to sign.'
          }
          confirmLabel={action === 'freeze' ? 'Freeze vault' : 'Unfreeze vault'}
          tone={action === 'freeze' ? 'danger' : 'neutral'}
          onConfirm={() => void run()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </section>
  )
}
