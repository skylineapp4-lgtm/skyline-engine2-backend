import { SuppressionRecord } from '../models'
import { getEnv, getMode } from '../config/env'
import { canSendOutbound, normalizeEmail } from '../core/communication'
import { ConfigError } from '../core/errors'
import { isSmtpConfigured, smtpSend, type EmailAttachment } from '../integrations/email'
import { liveGuard } from './live-guard'

export function emailTestAllowlist(): string[] {
  return getEnv('EMAIL_TEST_ALLOWLIST')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function isSuppressed(email: string, scope: 'all' | 'prospecting' | 'followup' | null = null): Promise<boolean> {
  const normalized = normalizeEmail(email)
  if (!normalized) return false
  const scopes = scope ? ['all', scope] : ['all', 'prospecting', 'followup']
  const hit = await SuppressionRecord.findOne({ email: normalized, active: true, scope: { $in: scopes } }).lean()
  return !!hit
}

export async function addSuppression(
  email: string,
  input: { source?: string; reason?: string; scope?: 'all' | 'prospecting' | 'followup'; createdBy?: string } = {},
): Promise<void> {
  const normalized = normalizeEmail(email)
  if (!normalized) return
  await SuppressionRecord.updateOne(
    { email: normalized, scope: input.scope ?? 'all' },
    {
      $setOnInsert: {
        email: normalized,
        scope: input.scope ?? 'all',
        source: input.source ?? 'customer_reply',
        reason: input.reason ?? '',
        active: true,
        createdBy: input.createdBy ?? 'system',
      },
    },
    { upsert: true },
  )
}

export interface OutboundResult {
  status: 'sent' | 'failed' | 'suppressed' | 'blocked_test_mode'
  messageId?: string
  reason?: string
}

/**
 * The single gate for outbound mail. Test mode only allows allowlisted recipients;
 * live mode requires a fully activated live configuration.
 */
export async function deliverOutboundEmail(input: {
  to: string
  subject: string
  text: string
  attachments?: EmailAttachment[]
  purpose: string
  inReplyTo?: string
  references?: string[]
  /** Only for the CEO's own verification email sent from Settings before live activation. */
  allowBeforeLiveActivation?: boolean
}): Promise<OutboundResult> {
  const to = normalizeEmail(input.to)
  if (await isSuppressed(to)) return { status: 'suppressed', reason: 'recipient_suppressed' }

  const mode = getMode()
  if (mode === 'live' && !input.allowBeforeLiveActivation) {
    const guard = await liveGuard()
    if (!guard.ok) throw new ConfigError(`Live sending is blocked: ${guard.reasons.join('; ')}`)
  }

  const decision = canSendOutbound({
    suppressed: false,
    mode,
    recipient: to,
    allowlist: emailTestAllowlist(),
  })
  if (!decision.allowed) {
    return { status: 'blocked_test_mode', reason: decision.reason }
  }

  if (!isSmtpConfigured()) throw new ConfigError('Email mailbox is not configured (SMTP)')

  try {
    const info = await smtpSend({
      to,
      subject: input.subject,
      text: input.text,
      attachments: input.attachments,
      inReplyTo: input.inReplyTo,
      references: input.references,
    })
    return { status: info.accepted.length > 0 || info.messageId ? 'sent' : 'failed', messageId: info.messageId }
  } catch (err) {
    return { status: 'failed', reason: (err as Error).message }
  }
}
