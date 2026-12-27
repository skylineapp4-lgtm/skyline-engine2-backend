import { getEnv } from '../config/env'
import { ConfigError, UpstreamError } from '../core/errors'
import { mapPaystackVerification, type ProviderVerification } from '../core/payments'

export function paystackConfig() {
  const secretKey = getEnv('PAYSTACK_SECRET_KEY')
  return {
    secretKey,
    baseUrl: getEnv('PAYSTACK_BASE_URL', 'https://api.paystack.co').replace(/\/+$/, ''),
    webhookSecret: getEnv('PAYSTACK_WEBHOOK_SECRET', secretKey),
  }
}

export function isPaystackConfigured(): boolean {
  return paystackConfig().secretKey !== ''
}

function authHeaders() {
  const { secretKey } = paystackConfig()
  if (!secretKey) throw new ConfigError('Paystack secret key is not configured')
  return { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' }
}

async function paystackFetch<T>(path: string, init: RequestInit, timeoutMs = 20_000): Promise<T> {
  const { baseUrl } = paystackConfig()
  let res: Response
  try {
    res = await fetch(`${baseUrl}${path}`, { ...init, headers: { ...authHeaders(), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    throw new UpstreamError(`Paystack request failed: ${(err as Error).message}`)
  }
  const text = await res.text()
  let body: any = null
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  if (!res.ok || (body && body.status === false)) {
    const message = body?.message || `HTTP ${res.status}`
    const error = new UpstreamError(`Paystack: ${message}`, { status: res.status })
    ;(error as any).httpStatus = res.status
    ;(error as any).paystackMessage = message
    throw error
  }
  return body as T
}

export async function paystackInitialize(input: {
  email: string
  amountMinor: number
  currency: string
  reference: string
  callbackUrl?: string
  metadata?: Record<string, unknown>
}): Promise<{ authorizationUrl: string; accessCode: string; reference: string }> {
  const body = await paystackFetch<{ data: { authorization_url: string; access_code: string; reference: string } }>(
    '/transaction/initialize',
    {
      method: 'POST',
      body: JSON.stringify({
        email: input.email,
        amount: input.amountMinor,
        currency: input.currency,
        reference: input.reference,
        callback_url: input.callbackUrl,
        metadata: input.metadata,
      }),
    },
  )
  if (!body?.data?.authorization_url) throw new UpstreamError('Paystack did not return an authorization URL')
  return {
    authorizationUrl: body.data.authorization_url,
    accessCode: body.data.access_code,
    reference: body.data.reference,
  }
}

/** Returns null when Paystack has no record of the reference (never treated as paid). */
export async function paystackVerify(reference: string): Promise<ProviderVerification | null> {
  try {
    const body = await paystackFetch<unknown>(`/transaction/verify/${encodeURIComponent(reference)}`, { method: 'GET' })
    return mapPaystackVerification(body)
  } catch (err) {
    const msg = String((err as any).paystackMessage ?? '').toLowerCase()
    if (msg.includes('not found') || (err as any).httpStatus === 404) return null
    throw err
  }
}

export async function paystackPing(): Promise<{ ok: boolean; message: string }> {
  if (!isPaystackConfigured()) return { ok: false, message: 'Paystack secret key is not configured' }
  try {
    const body = await paystackFetch<{ status: boolean; data?: unknown[] }>('/balance', { method: 'GET' }, 12_000)
    const count = Array.isArray(body?.data) ? body.data.length : 0
    return { ok: true, message: `Paystack reachable, ${count} currency balance(s) visible` }
  } catch (err) {
    return { ok: false, message: `Paystack check failed: ${(err as Error).message}` }
  }
}
