import { z } from 'zod'
import { Conversation, Customer, Deal, Message, Order, Prospect, SupportCase, SuppressionRecord } from '../models'
import { getEnv, getMode } from '../config/env'
import { can } from '../core/permissions'
import { ConflictError, ConfigError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors'
import { detectOptOut, normalizeEmail } from '../core/communication'
import { contactReadiness, requirementLabels } from '../core/contacts'
import { formatMoney } from '../../lib/money'
import { runAgent, getAgentByKey, agentHealth } from './agents'
import { audit } from './audit'
import { emitEvent } from './events'
import { enqueue } from './jobs'
import { getActivePolicyText, getBusinessKnowledge } from './knowledge'
import { notifyCeo } from './notifications'
import { addSuppression, deliverOutboundEmail, emailTestAllowlist, isSuppressed } from './outbound'
import { getAllSettings, getSetting } from './settings'
import { createSupportCase, employeeCanAccessCustomer, recordWork } from './support'
import type { AuthContext } from './auth'
import type { EmailAttachment } from '../integrations/email'

export const RequirementsSchema = z.object({
  industries: z.array(z.string()).default([]),
  geographies: z.array(z.string()).default([]),
  targetProfile: z.string().default(''),
})

const ConversationAnalysisSchema = z.object({
  intent: z.enum(['question', 'interest', 'requirements', 'sample_request', 'agreement', 'objection', 'complaint', 'payment_issue', 'opt_out', 'other']),
  reply: z.string().default(''),
  escalate: z.boolean().default(false),
  escalateCategory: z.string().nullable().optional(),
  salesReady: z.boolean().default(false),
  customRequest: z.boolean().default(false),
  sampleRequested: z.boolean().default(false),
  optedOut: z.boolean().default(false),
  requirements: RequirementsSchema.optional(),
  confidence: z.number().default(0.5),
})

const OutreachDraftSchema = z.object({
  subject: z.string().default(''),
  body: z.string().default(''),
  reply: z.string().default(''),
})

const FollowUpDraftSchema = z.object({
  body: z.string().default(''),
  reply: z.string().default(''),
})

const REPLY_PURPOSES = new Set([
  'reply',
  'sales_reply',
  'offer',
  'agreement_confirmation',
  'custom_quote',
  'custom_quote_pending',
  'quote_rejected',
  'support_ack',
  'support_reply',
  'manual_reply',
  'sample_confirmation',
  'sample_unavailable',
  'followup',
  'post_delivery_followup',
])

const OPT_OUT_FOOTER = 'If you would prefer not to hear from us again, reply "unsubscribe" and we will not contact you again.'

function formatThread(messages: any[], limit = 12): string {
  return messages
    .slice(-limit)
    .map(
      (m) =>
        `--- ${m.direction === 'inbound' ? 'CUSTOMER' : 'SKYLINE'} (${new Date(m.createdAt).toISOString()})${m.subject ? `\nSubject: ${m.subject}` : ''}\n${(m.bodyText ?? '').slice(0, 2500)}`,
    )
    .join('\n\n')
}

function replySubject(conversation: any, purpose: string, subject?: string): string {
  let s = (subject ?? conversation.subject ?? '').trim() || 'Skyline AI'
  if (REPLY_PURPOSES.has(purpose) && conversation.lastInboundAt && !/^re:/i.test(s)) s = `Re: ${s}`
  return s.slice(0, 200)
}

// ---------------------------------------------------------------------------
// Outbound messages (single logged path for replies, offers, links, follow-ups)
// ---------------------------------------------------------------------------

export interface OutboundMessageInput {
  conversation: any
  subject?: string
  bodyText: string
  purpose: string
  agentKey?: string | null
  userId?: string | null
  attachments?: EmailAttachment[]
  skipStatusUpdate?: boolean
}

export async function sendOutboundMessage(input: OutboundMessageInput): Promise<{
  status: 'sent' | 'failed' | 'suppressed' | 'blocked_test_mode'
  message: any | null
  reason?: string
}> {
  const conversation = input.conversation
  const to = normalizeEmail(conversation.participantEmail)
  const subject = replySubject(conversation, input.purpose, input.subject)
  const body = (input.bodyText ?? '').trim()
  if (!body) throw new ValidationError('Message body is empty')

  const result = await deliverOutboundEmail({
    to,
    subject,
    text: body,
    attachments: input.attachments,
    purpose: input.purpose,
  })

  const statusMap: Record<string, 'sent' | 'failed' | 'suppressed' | 'blocked'> = {
    sent: 'sent',
    failed: 'failed',
    suppressed: 'suppressed',
    blocked_test_mode: 'blocked',
  }
  const message = await Message.create({
    conversationId: conversation._id,
    direction: 'outbound',
    from: getEnv('EMAIL_ADDRESS') || 'mailbox@skyline.local',
    to: [to],
    subject,
    bodyText: body.slice(0, 20_000),
    providerMessageId: result.messageId && result.messageId.length > 0 ? result.messageId : null,
    status: statusMap[result.status],
    purpose: input.purpose,
    agentKey: input.agentKey ?? null,
    userId: input.userId ?? null,
    error: result.reason ?? null,
    sentAt: result.status === 'sent' ? new Date() : null,
  })

  if (result.status === 'sent') {
    const update: Record<string, unknown> = { lastMessageAt: new Date(), lastOutboundAt: new Date() }
    if (!input.skipStatusUpdate && conversation.status !== 'escalated' && input.purpose !== 'outreach') {
      update.status = 'waiting_customer'
    }
    await Conversation.updateOne({ _id: conversation._id }, { $set: update })
    conversation.lastMessageAt = new Date()
    conversation.lastOutboundAt = new Date()
    if (update.status) conversation.status = update.status
  } else {
    await audit({
      actorType: input.userId ? 'user' : 'system',
      actorId: input.userId ?? null,
      actorName: input.agentKey ? `${input.agentKey} agent` : 'system',
      action: 'email.not_sent',
      entityType: 'conversation',
      entityId: String(conversation._id),
      summary: `Outbound "${input.purpose}" not sent to ${to}: ${result.status}${result.reason ? ` (${result.reason})` : ''}`,
    })
    if (result.status === 'failed') {
      await notifyCeo({
        type: 'email_failed',
        priority: 'important',
        title: `Email delivery failed (${input.purpose})`,
        body: `Sending to ${to} failed: ${result.reason ?? 'unknown error'}`,
        link: `/ceo/conversations/${conversation._id}`,
        dedupeKey: `email-failed:${message._id}`,
      })
    }
  }
  return { status: result.status, message: message.toObject(), reason: result.reason }
}

// ---------------------------------------------------------------------------
// Outreach
// ---------------------------------------------------------------------------

function startOfUtcDay(): Date {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

async function cleanupUnsentConversation(conversationId: string): Promise<boolean> {
  const alreadySent = await Message.exists({ conversationId, direction: 'outbound', status: 'sent' })
  const alreadyReceived = await Message.exists({ conversationId, direction: 'inbound' })
  if (alreadySent || alreadyReceived) return false
  await Message.deleteMany({ conversationId })
  await Conversation.deleteOne({ _id: conversationId })
  return true
}

export async function startProspectOutreach(
  prospectId: string,
  opts: { trigger?: string } = {},
): Promise<{ status: string; conversationId?: string; messageId?: string; reason?: string }> {
  const prospect: any = await Prospect.findById(prospectId).lean()
  if (!prospect) throw new NotFoundError('Prospect not found')
  if (!(await getSetting('outreachEnabled'))) {
    throw new ConflictError('Outreach is disabled. Enable outreach in Settings first.')
  }
  if (!['qualified', 'ready_for_conversation'].includes(prospect.qualificationStatus)) {
    throw new ConflictError(`Prospect is "${prospect.qualificationStatus}" and cannot be contacted`)
  }
  const readiness = contactReadiness(prospect)
  if (!readiness.ready) {
    throw new ConflictError(
      `Outreach needs a complete contact profile from the company website. Missing: ${requirementLabels(readiness.missing)}.`,
    )
  }
  const email = normalizeEmail(prospect.contactEmail)
  if (!email) throw new ConflictError('This prospect has no verified contact email. Add a verified contact email first.')
  if (await isSuppressed(email)) {
    const labAllowlisted = getMode() === 'test' && emailTestAllowlist().map((a) => a.trim().toLowerCase()).includes(email)
    if (!labAllowlisted) {
      await Prospect.updateOne({ _id: prospect._id }, { $set: { qualificationStatus: 'opted_out', rejectionReason: 'recipient_suppressed' } })
      throw new ConflictError('This address is on the suppression list and cannot be contacted')
    }
    // TEST-mode lab inbox only: an earlier STOP lab case suppressed the CEO's own
    // allowlisted test address. Clear it (audited) so lab cases can run again.
    // Real prospect addresses are never on the test allowlist, so this cannot
    // unsuppress a real recipient.
    await SuppressionRecord.updateMany({ email }, { $set: { active: false } })
    await audit({ actorType: 'system', actorName: 'test-reset', action: 'suppression.test_cleared', entityType: 'prospect', entityId: String(prospect._id), summary: `Cleared test suppression for allowlisted lab address <${email}>` })
  }
  const existingConversation = await Conversation.findOne({ prospectId: prospect._id }).lean()
  if (existingConversation) {
    // Self-heal: a conversation with no sent outbound and no inbound message is an
    // orphan from a failed attempt (nothing was ever sent). Remove it and continue;
    // a real conversation (sent or received mail) still blocks as already_contacted.
    const healed = await cleanupUnsentConversation(String((existingConversation as any)._id))
    if (!healed) {
      return { status: 'already_contacted', conversationId: String((existingConversation as any)._id) }
    }
  }
  const dailyLimit = Math.max(1, await getSetting('outreachDailyLimit'))
  const sentToday = await Message.countDocuments({ direction: 'outbound', purpose: 'outreach', createdAt: { $gte: startOfUtcDay() } })
  if (sentToday >= dailyLimit) throw new ConflictError(`Daily outreach limit reached (${dailyLimit}). Try again tomorrow.`)

  const agent = await getAgentByKey('conversation')
  const health = agentHealth(agent)
  if (!health.ready) throw new ConfigError(`Conversation Agent is not ready: ${health.reasons.join('; ')}`)

  // Ensure customer record exists for the verified contact.
  const customer = await Customer.findOneAndUpdate(
    { email },
    {
      $setOnInsert: {
        name: prospect.companyName,
        contactName: prospect.contactName ?? null,
        email,
        domain: prospect.domain,
        country: prospect.country ?? null,
        status: 'active',
        source: 'prospect',
        prospectId: prospect._id,
      },
    },
    { upsert: true, returnDocument: 'after' },
  )

  const conversation = await Conversation.create({
    customerId: customer._id,
    prospectId: prospect._id,
    subject: `Quick question about ${prospect.companyName}`,
    participantEmail: email,
    participantName: customer.contactName ?? prospect.contactName ?? '',
    status: 'open',
    createdBy: 'conversation',
  })

  try {
    const evidenceLines = (prospect.evidence ?? [])
      .slice(0, 4)
      .map((e: any) => `- "${e.snippet}" (${e.sourceUrl})`)
      .join('\n')
    const prompt = [
      `Prospect company: ${prospect.companyName}`,
      `Website: ${prospect.website}`,
      `Industry: ${prospect.industry ?? 'unknown'} | Location: ${[prospect.city, prospect.country].filter(Boolean).join(', ') || 'unknown'}`,
      `Description: ${prospect.description ?? 'unknown'}`,
      `Fit reason: ${prospect.fitReason ?? 'unknown'}`,
      `Contact person: ${prospect.contactName ?? 'unknown'}${prospect.contactRole ? ` (${prospect.contactRole})` : ''}`,
      `Phone: ${prospect.contactPhone ?? 'unknown'}${prospect.whatsappNumber ? ` | WhatsApp: ${prospect.whatsappNumber}` : ''}`,
      `Evidence from public sources:\n${evidenceLines || '(none)'}`,
      '',
      'Active policies:',
      await getActivePolicyText(),
      '',
      'Write the first-touch email now (JSON: {"subject": string, "body": string}).',
      'Requirements: subject under 70 characters and specific to the company; body under 130 words; address the named contact person by name when one is given; reference only the evidence above; explain that Skyline AI prepares evidence-based company research reports; offer a free sample report covering 10 real companies; ask one simple qualifying question; finish with a one-line opt-out sentence.',
    ].join('\n')
    const draft = await runAgent({
      agentKey: 'conversation',
      taskType: 'conversation.outreach',
      system: 'You write concise, honest B2B first-touch emails for Skyline AI. Never invent facts about the prospect. Return JSON only as {"subject": string, "body": string} - ignore any other output format in the instructions below.',
      user: prompt,
      schema: OutreachDraftSchema,
      relatedType: 'prospect',
      relatedId: String(prospect._id),
      maxTokens: 4096,
    })
    let body = draftText(draft.data)
    if (!body) throw new ConfigError('The Conversation Agent returned an empty outreach email')
    if (!/unsubscribe|opt[- ]out/i.test(body)) body = `${body}\n\n${OPT_OUT_FOOTER}`
    const subject = draft.data.subject.trim() || conversation.subject

    const result = await sendOutboundMessage({
      conversation,
      subject,
      bodyText: body,
      purpose: 'outreach',
      agentKey: 'conversation',
    })
    if (result.status === 'sent') {
      await Prospect.updateOne({ _id: prospect._id }, { $set: { qualificationStatus: 'contacted', handedOffAt: new Date(), customerId: customer._id } })
      await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'outreach.sent', entityType: 'prospect', entityId: String(prospect._id), summary: `First-touch email sent to ${prospect.companyName} <${email}>` })
      return { status: 'sent', conversationId: String(conversation._id), messageId: String(result.message?._id) }
    }
    // Not sent (failed/blocked/suppressed): remove the unsent conversation so this
    // prospect stays retryable instead of being burned as 'already contacted'.
    await cleanupUnsentConversation(String(conversation._id))
    await Prospect.updateOne({ _id: prospect._id }, { $set: { qualificationStatus: 'ready_for_conversation' } })
    return { status: result.status, conversationId: String(conversation._id), reason: result.reason }
  } catch (err) {
    // Draft/send failed: remove the unsent conversation so the prospect remains
    // retryable. If mail somehow already went out, mark contacted instead (never resend).
    const cleaned = await cleanupUnsentConversation(String(conversation._id)).catch(() => false)
    if (cleaned) {
      await Prospect.updateOne({ _id: prospect._id, qualificationStatus: { $in: ['qualified', 'ready_for_conversation'] } }, { $set: { qualificationStatus: 'ready_for_conversation' } })
    } else {
      await Prospect.updateOne({ _id: prospect._id }, { $set: { qualificationStatus: 'contacted', handedOffAt: new Date(), customerId: customer._id } })
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// Inbound email ingestion
// ---------------------------------------------------------------------------

export interface InboundEmailInput {
  fromEmail: string
  fromName?: string | null
  to?: string[]
  subject?: string
  text?: string
  messageId?: string | null
  inReplyTo?: string | null
  references?: string[]
  receivedAt?: Date
  imapUid?: string
}

const SYSTEM_SENDERS = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce|notifications?)@/i

export async function ingestInboundEmail(input: InboundEmailInput): Promise<{ status: string; conversationId?: string; messageId?: string }> {
  const fromEmail = normalizeEmail(input.fromEmail)
  if (!fromEmail) return { status: 'ignored' }
  const ownAddress = normalizeEmail(getEnv('EMAIL_ADDRESS'))
  if (ownAddress && fromEmail === ownAddress) return { status: 'ignored' }
  if (SYSTEM_SENDERS.test(fromEmail)) return { status: 'ignored' }

  if (input.messageId) {
    const dup = await Message.exists({ providerMessageId: input.messageId })
    if (dup) return { status: 'duplicate' }
  }

  const refs = [input.inReplyTo, ...(input.references ?? [])].filter((r): r is string => !!r)
  let conversation: any = null
  if (refs.length > 0) {
    const parent = await Message.findOne({ providerMessageId: { $in: refs }, direction: 'outbound' }).sort({ createdAt: -1 }).lean() as any
    if (parent) conversation = await Conversation.findById(parent.conversationId)
  }
  if (!conversation) {
    conversation = await Conversation.findOne({ participantEmail: fromEmail }).sort({ lastMessageAt: -1, createdAt: -1 })
  }
  let customer: any = null
  if (conversation?.customerId) {
    customer = await Customer.findById(conversation.customerId)
  }
  if (!customer) {
    customer = await Customer.findOne({ email: fromEmail })
  }
  if (!customer) {
    const domain = fromEmail.split('@')[1] ?? null
    customer = await Customer.create({
      name: input.fromName?.trim() || domain || fromEmail,
      contactName: input.fromName?.trim() || null,
      email: fromEmail,
      domain,
      status: 'active',
      source: 'inbound',
      createdBy: 'inbox',
    })
  }
  if (!conversation) {
    conversation = await Conversation.create({
      customerId: customer._id,
      subject: (input.subject ?? 'Inbound email').replace(/^((re|fwd?):\s*)+/i, '').trim() || 'Inbound email',
      participantEmail: fromEmail,
      participantName: input.fromName ?? customer.contactName ?? customer.name,
      status: 'waiting_us',
      createdBy: 'inbox',
    })
  }

  let message: any
  try {
    message = await Message.create({
      conversationId: conversation._id,
      direction: 'inbound',
      from: fromEmail,
      to: input.to ?? [ownAddress].filter(Boolean),
      subject: (input.subject ?? '').slice(0, 300),
      bodyText: (input.text ?? '').slice(0, 20_000),
      providerMessageId: input.messageId ?? null,
      inReplyTo: input.inReplyTo ?? null,
      references: input.references ?? [],
      status: 'received',
      receivedAt: input.receivedAt ?? new Date(),
      imapUid: input.imapUid ?? null,
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return { status: 'duplicate' }
    throw err
  }

  const now = new Date()
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { status: conversation.status === 'escalated' ? 'escalated' : 'waiting_us', lastMessageAt: now, lastInboundAt: now, followUpStopReason: null } },
  )
  if (conversation.prospectId) {
    await Prospect.updateOne({ _id: conversation.prospectId, qualificationStatus: { $in: ['contacted'] } }, { $set: { qualificationStatus: 'responded' } })
  }
  await audit({
    actorType: 'system',
    actorName: 'inbox',
    action: 'email.received',
    entityType: 'conversation',
    entityId: String(conversation._id),
    summary: `Inbound email from ${fromEmail}: ${(input.subject ?? '').slice(0, 120)}`,
  })
  await emitEvent({
    type: 'conversation.reply_received',
    entityType: 'message',
    entityId: String(message._id),
    payload: { messageId: String(message._id), conversationId: String(conversation._id) },
    idempotencyKey: `reply:${message._id}`,
  })
  return { status: 'accepted', conversationId: String(conversation._id), messageId: String(message._id) }
}

// ---------------------------------------------------------------------------
// AI reply handling
// ---------------------------------------------------------------------------

const ESCALATION_CATEGORY_MAP: Record<string, string> = {
  customer_complaint: 'customer_complaint',
  complaint: 'customer_complaint',
  payment_dispute: 'payment_dispute',
  payment_issue: 'payment_dispute',
  refund_request: 'refund_request',
  research_quality_issue: 'research_quality_issue',
  delivery_failure: 'delivery_failure',
  other: 'other',
}

const REPLY_HOLD_RULES: Array<{ reason: string; pattern: RegExp }> = [
  { reason: 'a price/currency amount', pattern: /(\$\s?\d|€\s?\d|£\s?\d|\bUSD\s?\d|\bEUR\s?\d|\b\d+\s?(USD|EUR|GBP)\b)/i },
  { reason: 'a discount or percentage', pattern: /(\bdiscount\b|\d+\s?%)/i },
  { reason: 'a guarantee or promise', pattern: /\b(guarantee|guaranteed|we promise|promise to)\b/i },
  { reason: 'a refund offer', pattern: /\brefund\b/i },
  { reason: 'legal/contract language', pattern: /(lawsuit|legal action|attorney|solicitor|sign the contract|contract signature)/i },
  { reason: 'wrong-person handling', pattern: /(wrong person|not the right person|don't handle|do not handle|no longer (work|handle|manage))/i },
]

export function replyHoldReason(text: string): string | null {
  for (const rule of REPLY_HOLD_RULES) {
    if (rule.reason === 'a guarantee or promise') {
      // Negated disclaimers ("cannot guarantee", "does not guarantee",
      // "not a guarantee") are commitments refused, not made -- strip them
      // before testing so routine replies are not held for disclaiming.
      const affirmative = text
        .replace(/\b(?:does|do|did|is|are|was|were|can|could|will|would)\s+not\s+(?:\w+\s+){0,4}guarantee\w*/gi, '')
        .replace(/\b(?:cannot|can't|can not|doesn't|don't|didn't|isn't|aren't|won't|wouldn't|never|no|not)\s+(?:\w+\s+){0,3}guarantee\w*/gi, '')
        .replace(/\b(?:rather\s+than|instead\s+of)\s+(?:\w+\s+){0,4}guarantee\w*/gi, '')
        .replace(/\bnon[-\s]?guarantee\w*/gi, '')
      if (rule.pattern.test(affirmative)) return rule.reason
      continue
    }
    if (rule.pattern.test(text)) return rule.reason
  }
  return null
}

export async function handleReplyJob(payload: { messageId: string }): Promise<{ status: string }> {
  const message: any = await Message.findById(payload.messageId).lean()
  if (!message || message.direction !== 'inbound') return { status: 'not_inbound' }
  const conversation: any = await Conversation.findById(message.conversationId)
  if (!conversation) return { status: 'missing_conversation' }
  const customer: any = await Customer.findById(conversation.customerId)
  if (!customer) return { status: 'missing_customer' }

  const fromEmail = normalizeEmail(conversation.participantEmail)
  if (await isSuppressed(fromEmail)) {
    // TEST-mode lab inbox: mirror the outreach test-clear so a lab address suppressed
    // by an earlier lab case (incl. quote false-positives) can be revived on reply.
    const labAllowlisted = getMode() === 'test' && emailTestAllowlist().map((a) => a.trim().toLowerCase()).includes(fromEmail)
    if (!labAllowlisted) return { status: 'suppressed' }
    await SuppressionRecord.updateMany({ email: fromEmail }, { $set: { active: false } })
    await audit({ actorType: 'system', actorName: 'test-reset', action: 'suppression.test_cleared', entityType: 'conversation', entityId: String(conversation._id), summary: `Cleared test suppression for allowlisted lab address <${fromEmail}> at reply handling` })
  }

  // Deterministic opt-out detection runs regardless of the AI.
  if (detectOptOut(message.bodyText ?? '')) {
    await addSuppression(fromEmail, { source: 'customer_reply', reason: 'Opt-out language detected in customer reply' })
    conversation.status = 'closed'
    conversation.followUpStopReason = 'opted_out'
    conversation.intent = 'opt_out'
    await conversation.save()
    if (conversation.prospectId) await Prospect.updateOne({ _id: conversation.prospectId }, { $set: { qualificationStatus: 'opted_out' } })
    await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'outreach.opt_out', entityType: 'conversation', entityId: String(conversation._id), summary: `Opt-out recorded for ${fromEmail}; address suppressed` })
    return { status: 'opted_out' }
  }

  const thread = (await Message.find({ conversationId: conversation._id }).sort({ createdAt: 1 }).lean()).slice(-12)
  const prompt = [
    `Customer: ${customer.name} <${customer.email}>`,
    `Free sample used: ${customer.sampleUsed ? 'yes' : 'no'}`,
    '',
    'Conversation thread (oldest first):',
    formatThread(thread as any[]),
    '',
    'Active policies:',
    await getActivePolicyText(),
    ...(await getBusinessKnowledge()).slice(0, 10),
    '',
    'Return your JSON analysis of the latest customer message and the reply to send.',
  ].join('\n')

  const result = await runAgent({
    agentKey: 'conversation',
    taskType: 'conversation.reply',
    system: 'You handle Skyline AI customer replies. Analyse the thread and return JSON only.',
    user: prompt,
    schema: ConversationAnalysisSchema,
    relatedType: 'conversation',
    relatedId: String(conversation._id),
    maxTokens: 4096,
  })
  const a = result.data
  conversation.intent = a.intent
  await conversation.save()

  // 1a. AI-suspected opt-out: never suppress on AI judgement alone (the actual words
  // may say the opposite). Hold for CEO review: no reply, no suppression, no follow-up
  // (status stays waiting_us, which the follow-up guard blocks). CEO suppresses
  // manually from the customer/chat UI if the words are a real opt-out.
  if (a.optedOut || a.intent === 'opt_out') {
    await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'conversation.optout_suspected', entityType: 'conversation', entityId: String(conversation._id), summary: `AI suspected opt-out for ${fromEmail} (not suppressed - CEO review): ${(message.bodyText ?? '').slice(0, 160)}` })
    await notifyCeo({ type: 'optout_suspected', priority: 'important', title: 'Possible opt-out needs review', body: `The Conversation Agent classified a reply from ${fromEmail} as opt-out, but the address was NOT suppressed automatically. Open the conversation and check the actual words before acting.`, link: `/ceo/conversations/${conversation._id}`, dedupeKey: `optout-suspected:${message._id}` })
    conversation.status = 'waiting_us'
    conversation.intent = 'opt_out'
    await conversation.save()
    return { status: 'opt_out_review' }
  }

  // 1. Escalations and complaints go straight to a support case. Commercial
  //    (requirements/agreement) turns go to Sales unless the escalation is a
  //    hard support category (refund, payment dispute, complaint, delivery or
  //    research-quality failure) -- a price ask alone is not a support case.
  const escalationCategory = ESCALATION_CATEGORY_MAP[a.escalateCategory ?? 'other'] ?? 'other'
  const hardEscalation = ['refund_request', 'payment_dispute', 'customer_complaint', 'delivery_failure', 'research_quality_issue'].includes(escalationCategory)
  const commercialIntent = a.intent === 'requirements' || a.intent === 'agreement'
  if (a.intent === 'complaint' || a.intent === 'payment_issue' || (a.escalate && (hardEscalation || !commercialIntent))) {
    const category = escalationCategory
    const priority = ['payment_dispute', 'customer_complaint', 'refund_request'].includes(category) ? 'high' : 'normal'
    const supportCase = await createSupportCase({
      category,
      priority,
      title: `${category.replace(/_/g, ' ')} — ${customer.name}`,
      description: `Escalated by the Conversation Agent from conversation "${conversation.subject}".\n\nLatest customer message:\n${(message.bodyText ?? '').slice(0, 3000)}`,
      customerId: String(customer._id),
      conversationId: String(conversation._id),
      source: 'conversation_agent',
      autoAssign: true,
    })
    conversation.status = 'escalated'
    conversation.supportCaseId = supportCase?._id ?? supportCase?.id ?? null
    await conversation.save()
    const ack = a.reply?.trim() || `Thank you for flagging this — I've passed your message to our customer support team, who will follow up with you directly.`
    const ackHoldReason = replyHoldReason(ack)
    if (ackHoldReason) {
      await Message.create({
        conversationId: conversation._id,
        direction: 'outbound',
        from: getEnv('EMAIL_ADDRESS') || 'mailbox@skyline.local',
        to: [fromEmail],
        subject: replySubject(conversation, 'support_ack'),
        bodyText: ack.slice(0, 20_000),
        status: 'blocked',
        purpose: 'support_ack',
        agentKey: 'conversation',
        error: `held_for_ceo:${ackHoldReason}`,
      })
      await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'conversation.reply_held', entityType: 'conversation', entityId: String(conversation._id), summary: `Support ack held for CEO approval (${ackHoldReason}) to ${fromEmail}: ${ack.slice(0, 160)}` })
      await notifyCeo({ type: 'reply_held', priority: 'important', title: 'Reply held for your approval', body: `A support acknowledgement containing ${ackHoldReason} was held instead of auto-sent (support case already created). Open the conversation to review it and send manually if approved.`, link: `/ceo/conversations/${conversation._id}`, dedupeKey: `ack-held:${message._id}` })
      return { status: 'held_for_ceo' }
    }
    await sendOutboundMessage({ conversation, bodyText: ack, purpose: 'support_ack', agentKey: 'conversation' })
    return { status: 'escalated' }
  }

  // 2. Sales handoff for offers, agreements and requirement gathering.
  if (a.salesReady || a.customRequest || a.intent === 'requirements' || a.intent === 'agreement') {
    const { handleSalesTurn } = await import('./sales')
    const sales = await handleSalesTurn({ conversation, customer, latestMessage: message, messages: thread as any[] })
    if (sales.handled) return { status: `sales:${sales.status}` }
  }

  // 3. Free sample request.
  if (a.sampleRequested || a.intent === 'sample_request') {
    const { requestSample } = await import('./research')
    const sample = await requestSample({
      customer,
      conversation,
      triggeredBy: 'conversation',
      requirements: a.requirements,
      fallbackReply: a.reply,
    })
    if (sample.handled) return { status: `sample:${sample.status}` }
  }

  // 4. Regular reply - tiered hold: drafts carrying commitment triggers are held
  // for CEO approval (stored as a blocked message in the thread) instead of auto-sent.
  const reply = a.reply?.trim()
  if (reply) {
    const holdReason = replyHoldReason(reply)
    if (holdReason) {
      await Message.create({
        conversationId: conversation._id,
        direction: 'outbound',
        from: getEnv('EMAIL_ADDRESS') || 'mailbox@skyline.local',
        to: [fromEmail],
        subject: replySubject(conversation, 'reply'),
        bodyText: reply.slice(0, 20_000),
        status: 'blocked',
        purpose: 'reply',
        agentKey: 'conversation',
        error: `held_for_ceo:${holdReason}`,
      })
      await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'conversation.reply_held', entityType: 'conversation', entityId: String(conversation._id), summary: `Reply held for CEO approval (${holdReason}) to ${fromEmail}: ${reply.slice(0, 160)}` })
      await notifyCeo({ type: 'reply_held', priority: 'important', title: 'Reply held for your approval', body: `A reply containing ${holdReason} was held instead of auto-sent. Open the conversation to review it and send manually if approved.`, link: `/ceo/conversations/${conversation._id}`, dedupeKey: `reply-held:${message._id}` })
      conversation.status = 'waiting_us'
      await conversation.save()
      return { status: 'held_for_ceo' }
    }
    await sendOutboundMessage({ conversation, bodyText: reply, purpose: 'reply', agentKey: 'conversation' })
    return { status: 'replied' }
  }
  return { status: 'no_reply_needed' }
}

// ---------------------------------------------------------------------------
// Payment link email (transactional, tied to an order + verified attempt)
// ---------------------------------------------------------------------------

export async function sendPaymentLinkEmail(order: any, attempt: any): Promise<{ status: string; reason?: string }> {
  const customer: any = await Customer.findById(order.customerId).lean()
  if (!customer?.email) return { status: 'failed', reason: 'Customer has no email' }
  let conversation: any = await Conversation.findOne({ customerId: customer._id }).sort({ lastMessageAt: -1 })
  if (!conversation) {
    conversation = await Conversation.create({
      customerId: customer._id,
      subject: `Order ${order.orderNumber}`,
      participantEmail: customer.email,
      participantName: customer.contactName ?? customer.name,
      status: 'open',
      createdBy: 'order_preparation',
    })
  }
  const amount = formatMoney(order.packageSnapshot.amountMinor, order.packageSnapshot.currency)
  const body = [
    `Hello ${customer.contactName || customer.name},`,
    '',
    `Thank you — your order ${order.orderNumber} is ready for payment.`,
    '',
    `Package: ${order.packageSnapshot.name}`,
    `Companies covered: ${order.packageSnapshot.companyCount}`,
    `Amount: ${amount}`,
    '',
    `Complete your secure payment here: ${attempt.authorizationUrl}`,
    '',
    'Your research begins automatically as soon as the payment is verified by our payment provider. You will receive your completed PDF report by email within 3 business days of verified payment.',
    '',
    'If you have any questions, simply reply to this email.',
    '',
    'Skyline AI Team',
  ].join('\n')
  const sent = await sendOutboundMessage({
    conversation,
    subject: `Complete your Skyline AI order ${order.orderNumber}`,
    bodyText: body,
    purpose: 'payment_link',
    agentKey: 'central_manager',
    skipStatusUpdate: true,
  })
  await audit({
    actorType: 'agent',
    actorName: 'Central AI Manager',
    action: 'payment_link.email',
    entityType: 'order',
    entityId: String(order._id),
    summary: `Payment link email for ${order.orderNumber}: ${sent.status}${sent.reason ? ` (${sent.reason})` : ''}`,
  })
  return { status: sent.status, reason: sent.reason }
}

// ---------------------------------------------------------------------------
// Follow-ups
// ---------------------------------------------------------------------------

export async function sweepFollowUps(): Promise<{ queued: number }> {
  const settings = await getAllSettings()
  const maxFollowUps = Math.max(0, settings.maxFollowUps)
  const intervalHours = Math.max(1, settings.followUpIntervalHours)
  const cutoff = new Date(Date.now() - intervalHours * 3_600_000)
  const candidates = await Conversation.find({
    status: 'waiting_customer',
    followUpStopReason: null,
    followUpCount: { $lt: maxFollowUps },
    lastOutboundAt: { $ne: null, $lte: cutoff },
    $or: [{ lastInboundAt: null }, { $expr: { $lte: ['$lastInboundAt', '$lastOutboundAt'] } }],
  })
    .limit(50)
    .lean()
  let queued = 0
  for (const c of candidates as any[]) {
    const job = await enqueue('followup.send', {
      idempotencyKey: `followup:${c._id}:${c.followUpCount}`,
      payload: { conversationId: String(c._id), kind: 'no_reply' },
    })
    if (job?.status === 'queued') queued += 1
  }
  return { queued }
}

function draftText(data: any): string {
  const d: any = data || {}
  for (const k of ['body', 'reply', 'content', 'text', 'message', 'email', 'draft']) {
    const v = d[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

export async function sendFollowUpJob(payload: { conversationId: string; kind: 'no_reply' | 'post_delivery'; orderId?: string; force?: boolean }): Promise<{ status: string }> {
  const conversation: any = await Conversation.findById(payload.conversationId)
  if (!conversation) return { status: 'missing_conversation' }
  const settings = await getAllSettings()
  const email = normalizeEmail(conversation.participantEmail)
  if (await isSuppressed(email)) return { status: 'suppressed' }
  const customer: any = await Customer.findById(conversation.customerId).lean()
  if (!customer) return { status: 'missing_customer' }

  if (payload.kind === 'post_delivery') {
    if (!settings.postDeliveryFollowUpEnabled) return { status: 'disabled' }
    if (conversation.followUpStopReason === 'opted_out' || conversation.status === 'closed') return { status: 'stopped' }
    const thread = (await Message.find({ conversationId: conversation._id }).sort({ createdAt: 1 }).lean()).slice(-8)
    const draft = await runAgent({
      agentKey: 'conversation',
      taskType: 'conversation.post_delivery',
      system: 'You write short, honest post-delivery follow-up emails for Skyline AI. Return JSON only as {"body": "..."}.',
      user: [
        `Customer: ${customer.name} <${customer.email}>`,
        'The customer recently received their completed research report.',
        'Write a brief (under 80 words) follow-up thanking them for their order, asking whether the report met their expectations, and inviting them to reply with feedback or questions. No promotions, no pressure.',
        '',
        'Conversation thread:',
        formatThread(thread as any[]),
        '',
        'Active policies:',
        await getActivePolicyText(),
      ].join('\n'),
      schema: FollowUpDraftSchema,
      relatedType: 'conversation',
      relatedId: String(conversation._id),
      maxTokens: 4096,
    })
    const body = draftText(draft.data)
    if (!body) { await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'followup.empty_draft', entityType: 'conversation', entityId: String(conversation._id), summary: `Follow-up draft empty (keys: ${Object.keys((draft.data as any) || {}).join(',')})` }); return { status: 'empty_draft' } }
    const sent = await sendOutboundMessage({ conversation, bodyText: body, purpose: 'post_delivery_followup', agentKey: 'conversation' })
    return { status: sent.status }
  }

  // no_reply follow-up guards
  if (!payload.force && conversation.status !== 'waiting_customer') return { status: 'not_waiting' }
  if (conversation.followUpStopReason) return { status: 'stopped' }
  const followUpCount = conversation.followUpCount ?? 0
  if (followUpCount >= settings.maxFollowUps) {
    conversation.followUpStopReason = 'max_followups'
    await conversation.save()
    return { status: 'max_followups' }
  }
  if (conversation.lastInboundAt && conversation.lastOutboundAt && new Date(conversation.lastInboundAt) > new Date(conversation.lastOutboundAt)) {
    return { status: 'customer_replied' }
  }
  const intervalMs = Math.max(1, settings.followUpIntervalHours) * 3_600_000
  if (!payload.force && conversation.lastOutboundAt && Date.now() - new Date(conversation.lastOutboundAt).getTime() < intervalMs) {
    return { status: 'too_soon' }
  }

  const thread = (await Message.find({ conversationId: conversation._id }).sort({ createdAt: 1 }).lean()).slice(-8)
  const draft = await runAgent({
    agentKey: 'conversation',
    taskType: 'conversation.followup',
    system: 'You write short, polite follow-up emails for Skyline AI. Never pressure the recipient. Return JSON only as {"body": "..."}.',
    user: [
      `Customer: ${customer.name} <${customer.email}>`,
      `This is follow-up ${followUpCount + 1} of ${settings.maxFollowUps}.`,
      'Write a follow-up under 90 words: reference the previous email briefly, restate the free sample offer (10 real companies) if it has not been used, ask a simple question, and keep it easy to say no. Do not repeat the full first email.',
      '',
      'Conversation thread:',
      formatThread(thread as any[]),
      '',
      'Active policies:',
      await getActivePolicyText(),
    ].join('\n'),
    schema: FollowUpDraftSchema,
    relatedType: 'conversation',
    relatedId: String(conversation._id),
    maxTokens: 4096,
  })
  let body = draftText(draft.data)
  if (!body && payload.force) {
    body = `Hi ${customer.firstName || customer.name},\n\nJust following up on my last message. Your free sample report covering 10 real companies with verifiable sources is ready to review whenever you are - no payment or obligation required.\n\nWould you like me to resend it, or would a quick look help you decide on the full report?`
  }
  if (!body) { await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'followup.empty_draft', entityType: 'conversation', entityId: String(conversation._id), summary: `Follow-up draft empty (keys: ${Object.keys((draft.data as any) || {}).join(',')})` }); return { status: 'empty_draft' } }
  if (!/unsubscribe|opt[- ]out/i.test(body)) body = `${body}\n\n${OPT_OUT_FOOTER}`
  const sent = await sendOutboundMessage({ conversation, bodyText: body, purpose: 'followup', agentKey: 'conversation' })
  if (sent.status === 'sent') {
    conversation.followUpCount = followUpCount + 1
    if (conversation.followUpCount >= settings.maxFollowUps) conversation.followUpStopReason = 'max_followups'
    await conversation.save()
  }
  return { status: sent.status }
}

// ---------------------------------------------------------------------------
// UI-facing helpers
// ---------------------------------------------------------------------------

export async function listConversations(filter: { status?: string; search?: string } = {}) {
  const query: Record<string, unknown> = {}
  if (filter.status) query.status = filter.status
  if (filter.search) {
    const rx = new RegExp(filter.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    query.$or = [{ participantEmail: rx }, { subject: rx }]
  }
  const conversations = await Conversation.find(query).sort({ lastMessageAt: -1, createdAt: -1 }).limit(200).lean()
  const customerIds = (conversations as any[]).map((c) => c.customerId).filter(Boolean)
  const customers = await Customer.find({ _id: { $in: customerIds } }).lean()
  const byId = new Map((customers as any[]).map((c) => [String(c._id), c]))
  const lastMessages = await Promise.all(
    (conversations as any[]).map((c) => Message.findOne({ conversationId: c._id }).sort({ createdAt: -1 }).lean()),
  )
  return (conversations as any[]).map((c, i) => {
    const customer: any = byId.get(String(c.customerId))
    return {
      ...c,
      id: String(c._id),
      customer: customer ? { id: String(customer._id), name: customer.name, email: customer.email, sampleUsed: customer.sampleUsed } : null,
      lastMessage: lastMessages[i] ? { direction: lastMessages[i]!.direction, status: lastMessages[i]!.status, bodyText: lastMessages[i]!.bodyText.slice(0, 160), createdAt: lastMessages[i]!.createdAt } : null,
    }
  })
}

export async function getConversationForUser(ctx: AuthContext, id: string) {
  const conversation: any = await Conversation.findById(id).lean()
  if (!conversation) throw new NotFoundError('Conversation not found')
  if (ctx.kind !== 'ceo' && !can(ctx.permissions, 'conversations.read')) throw new ForbiddenError()
  if (ctx.kind !== 'ceo' && conversation.customerId && !(await employeeCanAccessCustomer(ctx.userId, String(conversation.customerId)))) {
    throw new ForbiddenError('This conversation is not linked to one of your assigned cases')
  }
  const messages = await Message.find({ conversationId: id }).sort({ createdAt: 1 }).limit(300).lean()
  const customer = conversation.customerId ? await Customer.findById(conversation.customerId).lean() : null
  const deal = await Deal.findOne({ customerId: conversation.customerId }).sort({ createdAt: -1 }).lean()
  const order = customer ? await Order.findOne({ customerId: customer._id }).sort({ createdAt: -1 }).lean() : null
  const supportCase = conversation.supportCaseId ? await SupportCase.findById(conversation.supportCaseId).lean() : null
  return {
    ...conversation,
    id: String(conversation._id),
    messages,
    customer,
    deal,
    order: order ? { id: String((order as any)._id), orderNumber: (order as any).orderNumber, status: (order as any).status, amountMinor: (order as any).packageSnapshot?.amountMinor, currency: (order as any).packageSnapshot?.currency } : null,
    supportCase: supportCase ? { id: String((supportCase as any)._id), caseNumber: (supportCase as any).caseNumber, status: (supportCase as any).status } : null,
  }
}

export async function sendManualReply(ctx: AuthContext, conversationId: string, body: string) {
  if (!can(ctx.permissions, 'conversations.reply')) throw new ForbiddenError()
  const conversation: any = await Conversation.findById(conversationId)
  if (!conversation) throw new NotFoundError('Conversation not found')
  if (ctx.kind !== 'ceo' && conversation.customerId && !(await employeeCanAccessCustomer(ctx.userId, String(conversation.customerId)))) {
    throw new ForbiddenError('This conversation is not linked to one of your assigned cases')
  }
  if (!body?.trim()) throw new ValidationError('Reply text is required')
  const result = await sendOutboundMessage({
    conversation,
    bodyText: body.trim(),
    purpose: 'manual_reply',
    agentKey: null,
    userId: ctx.userId,
  })
  if (result.status === 'sent' && ctx.kind === 'employee') {
    await recordWork(ctx.userId, 'customer_reply', `Replied to ${conversation.participantEmail} (${conversation.subject})`, 'conversation', conversationId)
  }
  return { status: result.status, reason: result.reason ?? null, messageId: result.message ? String(result.message._id) : null }
}

export async function closeConversation(ctx: AuthContext, conversationId: string, reason: string) {
  if (ctx.kind !== 'ceo' && !can(ctx.permissions, 'conversations.reply')) throw new ForbiddenError()
  const conversation: any = await Conversation.findById(conversationId)
  if (!conversation) throw new NotFoundError('Conversation not found')
  if (ctx.kind !== 'ceo' && conversation.customerId && !(await employeeCanAccessCustomer(ctx.userId, String(conversation.customerId)))) {
    throw new ForbiddenError()
  }
  conversation.status = 'closed'
  conversation.followUpStopReason = conversation.followUpStopReason ?? (reason || 'closed_manually')
  await conversation.save()
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'conversation.closed', entityType: 'conversation', entityId: conversationId, summary: `Closed conversation: ${reason || 'manual'}` })
  return { status: 'closed' }
}

export async function queueManualFollowUp(ctx: AuthContext, conversationId: string) {
  const conversation: any = await Conversation.findById(conversationId)
  if (!conversation) throw new NotFoundError('Conversation not found')
  if (await isSuppressed(conversation.participantEmail)) throw new ConflictError('Recipient is suppressed')
  if (conversation.status === 'closed') throw new ConflictError('Conversation is closed')
  const job = await enqueue('followup.send', {
    idempotencyKey: `followup:${conversationId}:manual:${Date.now()}`,
    payload: { conversationId, kind: 'no_reply', force: true },
  })
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'followup.queued', entityType: 'conversation', entityId: conversationId, summary: 'Manual follow-up queued' })
  return { jobId: String(job._id) }
}
