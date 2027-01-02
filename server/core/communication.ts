export interface OutboundDecision {
  allowed: boolean
  reason: string
}

function stripQuotedHistory(text: string): string {
  const keep: string[] = []
  for (const line of (text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('>')) break
    if (/^On .+ wrote:$/.test(trimmed)) break
    if (/^--\s*$/.test(trimmed)) break
    keep.push(line)
  }
  return keep.join('\n')
}

export function detectOptOut(text: string): boolean {
  const t = stripQuotedHistory(text ?? '').toLowerCase()
  if (t.trim().length < 80 && /(^|\n)\s*(stop|unsubscribe|opt out|opt-out)\s*\.?\s*(\n|$)/.test(t)) return true
  return [
    'unsubscribe',
    'opt out',
    'opt-out',
    'stop emailing',
    'stop contacting',
    'remove me from',
    'take me off',
    'do not email',
    "don't email",
    'do not contact',
    'no more emails',
    'not interested and remove',
    'leave us alone',
  ].some((phrase) => t.includes(phrase))
}

export function canSendOutbound(input: {
  suppressed: boolean
  mode: 'test' | 'live'
  recipient: string
  allowlist: string[]
  outreachEnabled?: boolean
  followUpCount?: number
  maxFollowUps?: number
  lastOutboundAt?: Date | null
  minIntervalHours?: number
  now?: Date
}): OutboundDecision {
  if (input.suppressed) return { allowed: false, reason: 'recipient_suppressed' }
  if (input.outreachEnabled === false) return { allowed: false, reason: 'outreach_disabled' }
  const recipient = (input.recipient ?? '').trim().toLowerCase()
  if (!recipient || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) {
    return { allowed: false, reason: 'invalid_recipient' }
  }
  if (input.mode === 'test') {
    const normalized = input.allowlist.map((a) => a.trim().toLowerCase()).filter(Boolean)
    if (normalized.length === 0) return { allowed: false, reason: 'test_mode_no_allowlist' }
    const allowed = normalized.some((entry) =>
      entry.startsWith('@') ? recipient.endsWith(entry) : entry === recipient,
    )
    if (!allowed) return { allowed: false, reason: 'test_mode_recipient_not_allowlisted' }
  }
  const followUpCount = input.followUpCount ?? 0
  const maxFollowUps = input.maxFollowUps ?? 2
  if (followUpCount >= maxFollowUps) return { allowed: false, reason: 'follow_up_limit_reached' }
  if (input.lastOutboundAt && input.minIntervalHours) {
    const now = (input.now ?? new Date()).getTime()
    const elapsedHours = (now - input.lastOutboundAt.getTime()) / 3_600_000
    if (elapsedHours < input.minIntervalHours) return { allowed: false, reason: 'follow_up_interval_not_reached' }
  }
  return { allowed: true, reason: 'allowed' }
}

export function normalizeEmail(address: string | undefined | null): string {
  return (address ?? '').trim().toLowerCase()
}

export function isValidEmail(address: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)
}

export function sanitizeHeaderValue(value: string): string {
  return (value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300)
}

export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}
