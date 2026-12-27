import { createHash } from 'node:crypto'
import { hmacSha512Hex } from './crypto'

export interface ExpectedPayment {
  reference: string
  amountMinor: number
  currency: string
  orderId: string
  customerId?: string
}

export interface ProviderVerification {
  status: string
  reference: string
  amountMinor: number
  currency: string
  transactionId: string | number | null
  metadata?: Record<string, unknown> | null
  paidAt?: string | null
  channel?: string | null
  gatewayResponse?: string | null
}

export interface VerificationDecision {
  ok: boolean
  code:
    | 'verified'
    | 'not_successful'
    | 'reference_mismatch'
    | 'amount_mismatch'
    | 'currency_mismatch'
    | 'order_mismatch'
    | 'missing_transaction_id'
  reason: string
}

function normaliseCurrency(c: string | undefined | null): string {
  return (c ?? '').trim().toUpperCase()
}

/** Time-ordered idempotent money comparison (integers in minor units only). */
export function evaluatePaymentVerification(
  expected: ExpectedPayment,
  provider: ProviderVerification,
): VerificationDecision {
  if ((provider.status ?? '').toLowerCase() !== 'success') {
    return { ok: false, code: 'not_successful', reason: `Provider reports transaction status "${provider.status}"` }
  }
  if (!provider.reference || provider.reference !== expected.reference) {
    return { ok: false, code: 'reference_mismatch', reason: 'Provider reference does not match the payment attempt' }
  }
  if (!Number.isInteger(provider.amountMinor) || provider.amountMinor !== expected.amountMinor) {
    return {
      ok: false,
      code: 'amount_mismatch',
      reason: `Expected ${expected.amountMinor} minor units, provider reported ${provider.amountMinor}`,
    }
  }
  if (normaliseCurrency(provider.currency) !== normaliseCurrency(expected.currency)) {
    return {
      ok: false,
      code: 'currency_mismatch',
      reason: `Expected ${expected.currency}, provider reported ${provider.currency}`,
    }
  }
  const metaOrderId = provider.metadata && typeof provider.metadata.orderId === 'string' ? provider.metadata.orderId : null
  if (metaOrderId && metaOrderId !== expected.orderId) {
    return { ok: false, code: 'order_mismatch', reason: 'Provider metadata orderId does not match this order' }
  }
  if (expected.customerId && provider.metadata && typeof provider.metadata.customerId === 'string') {
    if (provider.metadata.customerId !== expected.customerId) {
      return { ok: false, code: 'order_mismatch', reason: 'Provider metadata customerId does not match this customer' }
    }
  }
  if (provider.transactionId === null || provider.transactionId === undefined || provider.transactionId === '') {
    return { ok: false, code: 'missing_transaction_id', reason: 'Provider did not return a transaction identifier' }
  }
  return { ok: true, code: 'verified', reason: 'Payment verified against the provider' }
}

/** Paystack signs the raw webhook body with HMAC-SHA512 using the secret key. */
export function verifyPaystackSignature(rawBody: string, signatureHex: string | undefined, secret: string): boolean {
  if (!signatureHex || !secret) return false
  const computed = hmacSha512Hex(secret, rawBody)
  const a = Buffer.from(computed, 'utf8')
  const b = Buffer.from(signatureHex.trim().toLowerCase(), 'utf8')
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i]
  return diff === 0
}

export function webhookDedupeKey(provider: string, eventId: string | undefined | null, rawBody: string): string {
  if (eventId) return `${provider}:${eventId}`
  return `${provider}:sha256:${createHash('sha256').update(rawBody).digest('hex')}`
}

/** Maps a Paystack verify response body to the canonical ProviderVerification shape. */
export function mapPaystackVerification(body: unknown): ProviderVerification | null {
  if (!body || typeof body !== 'object') return null
  const root = body as { status?: boolean; data?: Record<string, unknown> }
  const data = root.data
  if (!data || typeof data !== 'object') return null
  return {
    status: String(data.status ?? ''),
    reference: String(data.reference ?? ''),
    amountMinor: typeof data.amount === 'number' ? data.amount : Number(data.amount),
    currency: String(data.currency ?? ''),
    transactionId: (data.id as string | number | null) ?? null,
    metadata: (data.metadata as Record<string, unknown> | null) ?? null,
    paidAt: typeof data.paid_at === 'string' ? data.paid_at : null,
    channel: typeof data.channel === 'string' ? data.channel : null,
    gatewayResponse: typeof data.gateway_response === 'string' ? data.gateway_response : null,
  }
}
