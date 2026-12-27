import { getEnv, getMode, missingLiveEnv, paystackKeyMode } from '../config/env'
import { getSetting } from './settings'

export interface LiveGuardResult {
  ok: boolean
  reasons: string[]
}

/**
 * Live mode is fail-closed: a mode switch alone never enables live payments or
 * outbound mail. Every required integration must be configured and activation approved.
 */
export async function liveGuard(): Promise<LiveGuardResult> {
  if (getMode() === 'test') return { ok: true, reasons: [] }
  const reasons: string[] = []
  const missing = missingLiveEnv()
  if (missing.length > 0) reasons.push(`Missing live environment variables: ${missing.join(', ')}`)
  const activation = await getSetting('liveActivation')
  if (!activation?.approvedAt) reasons.push('Live activation has not been completed in Settings')
  if (paystackKeyMode(getEnv('PAYSTACK_SECRET_KEY')) !== 'live') {
    reasons.push('PAYSTACK_SECRET_KEY must be a live key (sk_live_…) when SKYLINE_MODE=live')
  }
  return { ok: reasons.length === 0, reasons }
}

/** Ensures the Paystack key matches the current mode (never charge live in test or vice versa). */
export async function paymentModeGuard(): Promise<LiveGuardResult> {
  const mode = getMode()
  const keyMode = paystackKeyMode(getEnv('PAYSTACK_SECRET_KEY'))
  const reasons: string[] = []
  if (!getEnv('PAYSTACK_SECRET_KEY')) {
    reasons.push('PAYSTACK_SECRET_KEY is not configured')
  } else if (mode === 'test' && keyMode !== 'test') {
    reasons.push('SKYLINE_MODE=test requires a Paystack test key (sk_test_…)')
  } else if (mode === 'live' && keyMode !== 'live') {
    reasons.push('SKYLINE_MODE=live requires a Paystack live key (sk_live_…)')
  }
  if (mode === 'live') {
    const guard = await liveGuard()
    reasons.push(...guard.reasons)
  }
  return { ok: reasons.length === 0, reasons }
}
