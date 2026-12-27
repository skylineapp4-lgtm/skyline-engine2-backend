import { RateLimit } from '../models'

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSeconds: number
}

export async function consumeRateLimit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
  const now = new Date()
  const existing = await RateLimit.findOne({ key }).lean() as
    | { windowStart: Date; count: number; expiresAt: Date }
    | null
  if (!existing || new Date(existing.expiresAt).getTime() <= now.getTime()) {
    const expiresAt = new Date(now.getTime() + windowSeconds * 1000)
    await RateLimit.updateOne({ key }, { $set: { windowStart: now, count: 1, expiresAt } }, { upsert: true })
    return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 }
  }
  const count = (existing.count ?? 0) + 1
  await RateLimit.updateOne({ key }, { $set: { count } })
  if (count > limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((new Date(existing.expiresAt).getTime() - now.getTime()) / 1000))
    return { allowed: false, remaining: 0, retryAfterSeconds }
  }
  return { allowed: true, remaining: Math.max(0, limit - count), retryAfterSeconds: 0 }
}
