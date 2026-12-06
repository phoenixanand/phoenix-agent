import '../../../src/tracing'
import '../../../src/console-capture'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster } from 'sonner'
import { Boot } from './Boot'
import { installShareSync } from '../../../src/lib/share'
import './index.css'

const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: true } } })

installShareSync()

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Boot />
      <Toaster position="top-center" theme="dark" />
    </QueryClientProvider>
  </StrictMode>,
)
