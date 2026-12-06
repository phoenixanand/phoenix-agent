import type { RequestHandler } from 'express'
import { createGatewayMiddleware } from '@circle-fin/x402-batching/server'
import { paymentMiddlewareFromHTTPServer } from '@x402/express'
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer, type RoutesConfig } from '@x402/core/server'
import { ExactHederaScheme } from '@x402/hedera/exact/server'

export interface SaleInfo {
  payer: string
  /** In the asset's base units: USDC micro-units, or tinybar for HBAR. */
  amount: string
  network: string
  transaction: string | null
  agentId: string
}

/** The one thing that differs between the two ways of getting paid: how an unpaid request is turned away and a paid one admitted. */
export interface PaymentGate {
  readonly rail: 'gateway-nanopayments' | 'hedera-exact'
  readonly asset: { symbol: string; decimals: number }
  /** Express middleware for the paid route. It answers 402 until a valid payment is attached. */
  require(): RequestHandler
  /**
   * True when the payment is only settled after the handler has produced a good answer, so an answer that
   * fails costs nothing. False when it is settled before the handler runs.
   */
  readonly settlesAfterAnswer: boolean
  /** For gates that settle after the answer: told once per settled payment. Others never call it. */
  onSale(cb: (sale: SaleInfo) => void): void
}

export const PAID_ROUTE = '/trust-check/:agentId'

/** Circle Gateway nanopayments on Arc. The payment is settled before the handler runs. */
export function gatewayGate(o: { payTo: string; network: string; facilitatorUrl: string; price: string }): PaymentGate {
  const gateway = createGatewayMiddleware({ sellerAddress: o.payTo, networks: [o.network], facilitatorUrl: o.facilitatorUrl, description: 'Phoenix agent trust-check' })
  return {
    rail: 'gateway-nanopayments',
    asset: { symbol: 'USDC', decimals: 6 },
    require: () => gateway.require(`$${o.price}`) as RequestHandler,
    settlesAfterAnswer: false,
    onSale: () => undefined,
  }
}

/**
 * Native HBAR on Hedera through an x402 facilitator that pays the network fee. The buyer's signed transfer is
 * verified first, the handler runs, and the transfer is submitted only if the answer was a success.
 */
export function hederaGate(o: { payTo: string; network: string; facilitatorUrl: string; priceTinybar: string }): PaymentGate {
  const listeners: ((sale: SaleInfo) => void)[] = []
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: o.facilitatorUrl })).register(
    o.network as `${string}:${string}`,
    new ExactHederaScheme({ defaultAssets: { 'hedera:testnet': { asset: '0.0.0', decimals: 8 } } }),
  )
  resourceServer.onAfterSettle((ctx) => {
    const url = ctx.paymentPayload.resource?.url ?? ''
    const agentId = /\/trust-check\/(\d{1,18})(?:[/?#]|$)/.exec(url)?.[1] ?? ''
    const sale: SaleInfo = {
      payer: String(ctx.result.payer ?? ''),
      amount: String(ctx.result.amount ?? ctx.requirements.amount),
      network: String(ctx.requirements.network),
      transaction: ctx.result.transaction ? String(ctx.result.transaction) : null,
      agentId,
    }
    for (const cb of listeners) cb(sale)
    return Promise.resolve()
  })
  const routes: RoutesConfig = {
    [`GET ${PAID_ROUTE}`]: {
      accepts: { scheme: 'exact', network: o.network as `${string}:${string}`, payTo: o.payTo, price: { amount: o.priceTinybar, asset: '0.0.0' } },
      description: 'Phoenix agent trust-check',
      mimeType: 'application/json',
    },
  }
  const middleware = paymentMiddlewareFromHTTPServer(new x402HTTPResourceServer(resourceServer, routes))
  return {
    rail: 'hedera-exact',
    asset: { symbol: 'HBAR', decimals: 8 },
    require: () => middleware as RequestHandler,
    settlesAfterAnswer: true,
    onSale: (cb) => void listeners.push(cb),
  }
}
