import { useCallback, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { WagmiProvider, createConfig, http } from 'wagmi'
import { injected } from 'wagmi/connectors'
import { ConnectKitProvider } from 'connectkit'
import { App } from './App'
import { ApiDown, Loading } from './components/Screens'
import { useApiConfig, type ApiConfig } from './lib/api'
import { chainFor, networkFor } from './lib/network'
import { choiceInfo, initialChoice, NetworkChoiceContext, rememberChoice, type Choice } from './lib/choice'
import { setApiBase } from './lib/api'
import { registerChain } from '../../../src/tracing'
import type { NetworkConfig } from '@config'

const connectKitTheme = {
  '--ck-font-family': "'DM Sans', sans-serif",
  '--ck-body-background': '#122d45',
  '--ck-body-color': '#f9faf3',
  '--ck-primary-button-background': '#acc6e9',
  '--ck-primary-button-color': '#0d1b2f',
} as const

function Wallet({ api, network }: { api: ApiConfig; network: NetworkConfig }) {
  const config = useMemo(() => {
    const chain = chainFor(network)
    registerChain(chain.id, network.rpcUrl)
    return createConfig({ chains: [chain], connectors: [injected()], transports: { [chain.id]: http(network.rpcUrl) } })
  }, [network])
  return (
    <WagmiProvider config={config}>
      <ConnectKitProvider customTheme={connectKitTheme}>
        <App api={api} network={network} />
      </ConnectKitProvider>
    </WagmiProvider>
  )
}

/** Loads the API's own description of the network first, so the page always matches the running vault. */
function Page({ choice }: { choice: Choice }) {
  const config = useApiConfig()
  if (config.isPending) return <Loading />
  if (config.isError) return <ApiDown message={config.error.message} onRetry={() => void config.refetch()} />
  const network = networkFor(config.data.network.name)
  if (!network) {
    return <ApiDown message={`This dashboard does not know the network "${config.data.network.name}".`} onRetry={() => void config.refetch()} />
  }
  if (network.name !== choice) {
    // The API behind this choice answers for a different network. Showing it would mislabel every number.
    return (
      <ApiDown
        message={`The API for ${choiceInfo(choice).label} is answering for ${config.data.network.name}. Check which network it was started with.`}
        onRetry={() => void config.refetch()}
      />
    )
  }
  return <Wallet api={config.data} network={network} />
}

/** Holds which network is shown. Each network has its own API, so switching starts the page over. */
export function Boot() {
  const queryClient = useQueryClient()
  const [choice, setChoice] = useState<Choice>(initialChoice)
  // Set before the first request of this render, so nothing is read from the wrong API.
  setApiBase(choiceInfo(choice).base)

  const choose = useCallback(
    (next: Choice) => {
      setApiBase(choiceInfo(next).base)
      queryClient.removeQueries()
      rememberChoice(next)
      setChoice(next)
    },
    [queryClient],
  )
  const value = useMemo(() => ({ choice, choose }), [choice, choose])

  return (
    <NetworkChoiceContext.Provider value={value}>
      <Page key={choice} choice={choice} />
    </NetworkChoiceContext.Provider>
  )
}
