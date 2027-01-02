import { z } from 'zod'
import { ApprovalRequest, Conversation, Customer, Deal, Message, Order, Package, PriceVersion } from '../models'
import { ConflictError, NotFoundError, ValidationError } from '../core/errors'
import { formatMoney } from '../../lib/money'
import { getEnv } from '../config/env'
import { runAgent } from './agents'
import { audit, systemAudit } from './audit'
import { nextOrderNumber } from './counters'
import { emitEvent } from './events'
import { getActivePolicyText, getBusinessKnowledge } from './knowledge'
import { notifyCeo } from './notifications'
import { getSetting } from './settings'
import { createApprovalRequest } from './approvals'

export const DELIVERY_TARGET_HOURS = 72

export const RequirementsSchema = z.object({
  industries: z.array(z.string()).default([]),
  geographies: z.array(z.string()).default([]),
  targetProfile: z.string().default(''),
})

export interface DealRequirements {
  industries: string[]
  geographies: string[]
  targetProfile: string
  notes: string
}

function normalizeRequirements(input: Partial<DealRequirements> | undefined | null): DealRequirements {
  return {
    industries: Array.isArray(input?.industries) ? input!.industries.map(String).slice(0, 20) : [],
    geographies: Array.isArray(input?.geographies) ? input!.geographies.map(String).slice(0, 20) : [],
    targetProfile: typeof input?.targetProfile === 'string' ? input!.targetProfile.slice(0, 1000) : '',
    notes: typeof input?.notes === 'string' ? input!.notes.slice(0, 2000) : '',
  }
}

// ---------------------------------------------------------------------------
// Packages and price versions
// ---------------------------------------------------------------------------

export async function listPackages(includeArchived = false) {
  const filter = includeArchived ? {} : { status: { $ne: 'archived' } }
  const packages = await Package.find(filter).sort({ order: 1, createdAt: 1 }).lean()
  const prices = await PriceVersion.find({ status: 'approved' }).sort({ version: -1 }).lean()
  return (packages as any[]).map((p) => {
    const activePrice = (prices as any[]).find((v) => String(v.packageId) === String(p._id)) ?? null
    return { ...p, id: String(p._id), activePrice }
  })
}

export async function getActiveCatalog() {
  const packages = await listPackages()
  return packages.filter((p) => p.status === 'active' && p.activePrice)
}

export async function getCatalogPrompt(): Promise<string> {
  const catalog = await getActiveCatalog()
  if (catalog.length === 0) return 'No packages are currently approved for sale.'
  return catalog
    .map(
      (p: any) =>
        `- key: ${p.key} | name: ${p.name} | companies: ${p.companyCount} | price: ${formatMoney(p.activePrice.amountMinor, p.activePrice.currency)} (${p.activePrice.amountMinor} ${p.activePrice.currency} minor units) | deliverables: ${(p.deliverables ?? []).join('; ') || 'report'} | terms: ${p.activePrice.terms || 'standard'}`,
    )
    .join('\n')
}

export async function createPackage(
  actor: { id: string; name: string },
  input: {
    key: string
    name: string
    description?: string
    companyCount: number
    deliverables?: string[]
    amountMinor: number
    currency: string
    terms?: string
    order?: number
  },
) {
  const key = (input.key ?? '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-')
  if (!key) throw new ValidationError('Package key is required')
  if (!input.name?.trim()) throw new ValidationError('Package name is required')
  if (!Number.isInteger(input.companyCount) || input.companyCount < 1) throw new ValidationError('Company count must be a positive whole number')
  if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0) throw new ValidationError('Price must be a non-negative integer in minor units')
  const currency = (input.currency ?? 'USD').toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) throw new ValidationError('Currency must be a 3-letter code')

  let pkg: any
  try {
    pkg = await Package.create({
      key,
      name: input.name.trim(),
      description: input.description ?? '',
      companyCount: input.companyCount,
      deliverables: input.deliverables ?? ['Evidence-based company report (PDF)'],
      status: 'active',
      order: input.order ?? 0,
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ConflictError('A package with this key already exists')
    throw err
  }
  const price = await PriceVersion.create({
    packageId: pkg._id,
    version: 1,
    amountMinor: input.amountMinor,
    currency,
    terms: input.terms ?? 'Payment in advance. Delivered as a PDF within 3 business days of verified payment.',
    status: 'approved',
    approvedBy: actor.name,
    approvedAt: new Date(),
    effectiveAt: new Date(),
  })
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'package.created',
    entityType: 'package',
    entityId: String(pkg._id),
    summary: `Created package ${pkg.name} at ${formatMoney(price.amountMinor, price.currency)}`,
  })
  return { ...pkg.toObject(), id: String(pkg._id), activePrice: price.toObject() }
}

export async function updatePackage(
  actor: { id: string; name: string },
  id: string,
  input: { name?: string; description?: string; deliverables?: string[]; status?: 'draft' | 'active' | 'archived' },
) {
  const pkg = await Package.findById(id)
  if (!pkg) throw new NotFoundError('Package not found')
  if (input.name !== undefined) pkg.name = input.name.trim()
  if (input.description !== undefined) pkg.description = input.description
  if (input.deliverables !== undefined) pkg.deliverables = input.deliverables.map(String)
  if (input.status !== undefined) pkg.status = input.status
  await pkg.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'package.updated',
    entityType: 'package',
    entityId: String(pkg._id),
    summary: `Updated package ${pkg.name}`,
  })
  return pkg.toObject()
}

export async function addPriceVersion(
  actor: { id: string; name: string },
  packageId: string,
  input: { amountMinor: number; currency: string; terms?: string; notes?: string },
) {
  const pkg = await Package.findById(packageId)
  if (!pkg) throw new NotFoundError('Package not found')
  if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0) throw new ValidationError('Price must be a non-negative integer in minor units')
  const currency = (input.currency ?? 'USD').toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) throw new ValidationError('Currency must be a 3-letter code')
  const latest = await PriceVersion.findOne({ packageId }).sort({ version: -1 }).lean() as any
  const version = (latest?.version ?? 0) + 1
  // Previous approved versions are retired; existing deals and orders keep their own snapshot.
  await PriceVersion.updateMany({ packageId, status: 'approved' }, { $set: { status: 'retired' } })
  const price = await PriceVersion.create({
    packageId,
    version,
    amountMinor: input.amountMinor,
    currency,
    terms: input.terms ?? latest?.terms ?? '',
    notes: input.notes ?? '',
    status: 'approved',
    approvedBy: actor.name,
    approvedAt: new Date(),
    effectiveAt: new Date(),
  })
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'price.version.created',
    entityType: 'package',
    entityId: String(packageId),
    summary: `New price v${version} for ${pkg.name}: ${formatMoney(price.amountMinor, price.currency)}`,
  })
  return price.toObject()
}

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------

export async function listDeals(filter: { status?: string } = {}) {
  const query: Record<string, unknown> = {}
  if (filter.status) query.status = filter.status
  const deals = await Deal.find(query).sort({ createdAt: -1 }).limit(200).lean()
  const customerIds = (deals as any[]).map((d) => d.customerId)
  const customers = await Customer.find({ _id: { $in: customerIds } }).lean()
  const names = new Map((customers as any[]).map((c) => [String(c._id), c]))
  return (deals as any[]).map((d) => ({
    ...d,
    id: String(d._id),
    customer: names.get(String(d.customerId)) ? {
      id: String(names.get(String(d.customerId))!._id),
      name: names.get(String(d.customerId))!.name,
      email: names.get(String(d.customerId))!.email,
    } : null,
  }))
}

export async function getDeal(id: string) {
  const deal = await Deal.findById(id).lean() as any
  if (!deal) throw new NotFoundError('Deal not found')
  const customer = await Customer.findById(deal.customerId).lean()
  return { ...deal, id: String(deal._id), customer }
}

async function findOpenDeal(customerId: string, conversationId?: string | null) {
  const query: Record<string, unknown> = {
    customerId,
    status: { $in: ['open', 'requirements_gathered', 'quote_pending_approval', 'offer_presented'] },
  }
  if (conversationId) query.conversationId = conversationId
  return Deal.findOne(query).sort({ createdAt: -1 })
}

export async function createManualDeal(
  actor: { id: string; name: string },
  input: {
    customerId: string
    packageKey?: string
    customCompanyCount?: number
    companyCount?: number
    scope?: string
    requirements?: Partial<DealRequirements>
  },
) {
  const customer = await Customer.findById(input.customerId).lean() as any
  if (!customer) throw new NotFoundError('Customer not found')
  const requirements = normalizeRequirements(input.requirements)
  if (input.packageKey) {
    const catalog = await getActiveCatalog()
    const pkg = catalog.find((p: any) => p.key === input.packageKey)
    if (!pkg) throw new ValidationError('Package not found or not active')
    const price: any = pkg.activePrice
    const deal = await Deal.create({
      customerId: customer._id,
      packageId: pkg._id,
      packageKey: pkg.key,
      custom: false,
      companyCount: pkg.companyCount,
      scope: input.scope ?? pkg.description ?? '',
      requirements,
      status: 'offer_presented',
      agreedPrice: {
        amountMinor: price.amountMinor,
        currency: price.currency,
        priceVersionId: price._id,
        packageName: pkg.name,
        packageSnapshot: { packageId: pkg._id, name: pkg.name, companyCount: pkg.companyCount, priceVersionId: price._id, amountMinor: price.amountMinor, currency: price.currency, terms: price.terms },
        terms: price.terms,
      },
      createdByAgent: `manual:${actor.name}`,
      expiresAt: new Date(Date.now() + 14 * 24 * 3600_000),
    })
    await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'deal.created', entityType: 'deal', entityId: String(deal._id), summary: `Manual offer for ${customer.name} (${pkg.name})` })
    return deal.toObject()
  }
  const count = input.companyCount ?? input.customCompanyCount ?? 0
  if (!Number.isInteger(count) || count < 1) throw new ValidationError('Company count is required for a custom deal')
  const deal = await Deal.create({
    customerId: customer._id,
    custom: true,
    companyCount: count,
    scope: input.scope ?? '',
    requirements,
    status: 'quote_pending_approval',
    createdByAgent: `manual:${actor.name}`,
  })
  const approval = await createApprovalRequest({
    type: 'custom_quote',
    title: `Custom quote — ${customer.name} (${count} companies)`,
    reason: input.scope ?? 'Manual custom deal awaiting CEO pricing',
    relatedType: 'deal',
    relatedId: String(deal._id),
    requestedBy: `manual:${actor.name}`,
    payload: { dealId: String(deal._id), conversationId: null, customerId: String(customer._id), companyCount: count, scope: input.scope ?? '', currency: 'USD', requirements },
  })
  deal.quoteApprovalId = approval._id as any
  await deal.save()
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'deal.created', entityType: 'deal', entityId: String(deal._id), summary: `Manual custom deal for ${customer.name} awaiting approval` })
  return deal.toObject()
}

export async function recordManualAgreement(
  actor: { id: string; name: string },
  dealId: string,
  input: { agreementText: string },
) {
  const deal = await Deal.findById(dealId)
  if (!deal) throw new NotFoundError('Deal not found')
  if (deal.status !== 'offer_presented') throw new ConflictError('Only an offer that has been presented can be agreed')
  if (!deal.agreedPrice?.amountMinor && deal.agreedPrice?.amountMinor !== 0) {
    throw new ConflictError('This deal has no approved price snapshot')
  }
  if (!input.agreementText?.trim()) throw new ValidationError('Record the customer acceptance text')
  deal.agreement = {
    messageId: null,
    text: input.agreementText.trim().slice(0, 2000),
    agreedAt: new Date(),
    recordedBy: `manual:${actor.name}`,
    confirmedByAI: false,
  } as any
  deal.status = 'agreed'
  await deal.save()
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'deal.agreement.recorded', entityType: 'deal', entityId: String(deal._id), summary: 'Recorded manual customer agreement' })
  await emitEvent({ type: 'deal.agreed', entityType: 'deal', entityId: String(deal._id), payload: { dealId: String(deal._id) }, idempotencyKey: `deal.agreed:${deal._id}` })
  return deal.toObject()
}

export async function declineDeal(actor: { id: string; name: string }, dealId: string, reason: string) {
  const deal = await Deal.findById(dealId)
  if (!deal) throw new NotFoundError('Deal not found')
  if (!['open', 'requirements_gathered', 'quote_pending_approval', 'offer_presented'].includes(deal.status)) {
    throw new ConflictError('This deal can no longer be declined')
  }
  deal.status = 'declined'
  deal.requirements.notes = `${deal.requirements.notes}\nDeclined: ${reason}`.trim()
  await deal.save()
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'deal.declined', entityType: 'deal', entityId: String(deal._id), summary: `Deal declined: ${reason}` })
  return deal.toObject()
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export async function createOrderFromDeal(dealId: string, actorName = 'system') {
  const deal = await Deal.findById(dealId)
  if (!deal) throw new NotFoundError('Deal not found')
  if (deal.orderId) {
    const existing = await Order.findById(deal.orderId).lean()
    if (existing) return existing
  }
  if (deal.status !== 'agreed') throw new ConflictError('Order can only be created from an accepted offer')

  const snapshot: any = deal.agreedPrice
  if (!snapshot || !Number.isInteger(snapshot.amountMinor) || snapshot.amountMinor < 0 || !snapshot.currency) {
    throw new ConflictError('Deal has no approved price snapshot')
  }
  if (!snapshot.priceVersionId) throw new ConflictError('Deal price is not linked to an approved price version')
  const priceVersion = await PriceVersion.findById(snapshot.priceVersionId).lean() as any
  if (!priceVersion || !priceVersion.approvedBy) throw new ConflictError('Referenced price version was never approved')
  if (priceVersion.amountMinor !== snapshot.amountMinor || priceVersion.currency !== snapshot.currency) {
    throw new ConflictError('Deal price does not match the approved price version')
  }
  if (!deal.companyCount || deal.companyCount < 1) throw new ConflictError('Deal is missing the company count')

  const customer = await Customer.findById(deal.customerId).lean() as any
  if (!customer) throw new NotFoundError('Customer not found')

  const order = await Order.create({
    orderNumber: await nextOrderNumber(),
    customerId: deal.customerId,
    dealId: deal._id,
    packageSnapshot: {
      packageId: snapshot.packageSnapshot?.packageId ?? deal.packageId ?? null,
      name: snapshot.packageName ?? snapshot.packageSnapshot?.name ?? `Custom research report`,
      companyCount: deal.companyCount,
      priceVersionId: snapshot.priceVersionId,
      amountMinor: snapshot.amountMinor,
      currency: snapshot.currency,
      terms: snapshot.terms ?? priceVersion.terms ?? '',
    },
    requirements: {
      industries: deal.requirements.industries,
      geographies: deal.requirements.geographies,
      targetProfile: deal.requirements.targetProfile,
      notes: deal.requirements.notes,
      scope: deal.scope,
    },
    status: 'pending_payment',
    dueAt: new Date(Date.now() + DELIVERY_TARGET_HOURS * 3600_000),
    timeline: [{ status: 'pending_payment', at: new Date(), note: 'Order created from an accepted offer' }],
    createdBy: actorName,
  })
  deal.status = 'converted'
  deal.orderId = order._id as any
  await deal.save()
  await emitEvent({
    type: 'order.created',
    entityType: 'order',
    entityId: String(order._id),
    payload: { orderId: String(order._id) },
    idempotencyKey: `order.created:${order._id}`,
  })
  await systemAudit('order.created', `Order ${order.orderNumber} created for ${customer.name} at ${formatMoney(snapshot.amountMinor, snapshot.currency)}`, 'order', String(order._id), { amountMinor: snapshot.amountMinor, currency: snapshot.currency })
  await notifyCeo({
    type: 'order_created',
    priority: 'normal',
    title: `New order ${order.orderNumber}`,
    body: `${customer.name} accepted the offer for ${formatMoney(snapshot.amountMinor, snapshot.currency)}. Awaiting payment.`,
    link: `/ceo/orders/${order._id}`,
    entity: { type: 'order', id: String(order._id) },
    dedupeKey: `order.created:${order._id}`,
  })
  return order.toObject()
}

// ---------------------------------------------------------------------------
// AI sales turn
// ---------------------------------------------------------------------------

const SalesTurnSchema = z.object({
  action: z.enum(['offer', 'custom_quote_request', 'confirm_agreement', 'answer', 'none']),
  message: z.string().default(''),
  packageKey: z.string().nullable().optional(),
  companyCount: z.number().nullable().optional(),
  scope: z.string().nullable().optional(),
  requirements: RequirementsSchema.optional(),
  agreed: z.boolean().default(false),
  agreementText: z.string().nullable().optional(),
  approvalReason: z.string().nullable().optional(),
  confidence: z.number().default(0.5),
})

function formatThread(messages: any[]): string {
  return messages
    .map((m) => `--- ${m.direction === 'inbound' ? 'CUSTOMER' : 'SKYLINE'} (${new Date(m.createdAt).toISOString()})\nSubject: ${m.subject ?? ''}\n${(m.bodyText ?? '').slice(0, 2000)}`)
    .join('\n\n')
}

async function sendSalesEmail(input: {
  conversation: any
  purpose: string
  subject?: string
  bodyText: string
}): Promise<any | null> {
  if (!input.bodyText?.trim()) return null
  const { sendOutboundMessage, replyHoldReason } = await import('./conversations')
  if (input.purpose === 'sales_reply' || input.purpose === 'custom_quote_pending') {
    const holdReason = replyHoldReason(input.bodyText)
    if (holdReason) {
      await Message.create({
        conversationId: input.conversation._id,
        direction: 'outbound',
        from: getEnv('EMAIL_ADDRESS') || 'mailbox@skyline.local',
        to: [input.conversation.participantEmail],
        subject: input.subject || input.conversation.subject || 'Skyline AI',
        bodyText: input.bodyText.slice(0, 20_000),
        status: 'blocked',
        purpose: input.purpose,
        agentKey: 'sales',
        error: `held_for_ceo:${holdReason}`,
      })
      await audit({ actorType: 'agent', actorName: 'Sales Agent', action: 'conversation.reply_held', entityType: 'conversation', entityId: String(input.conversation._id), summary: `Sales reply held for CEO approval (${holdReason}): ${input.bodyText.slice(0, 160)}` })
      await notifyCeo({ type: 'reply_held', priority: 'important', title: 'Reply held for your approval', body: `A sales reply containing ${holdReason} was held instead of auto-sent. Open the conversation to review it and send manually if approved.`, link: `/ceo/conversations/${input.conversation._id}`, dedupeKey: `sales-held:${input.conversation._id}:${Date.now()}` })
      return null
    }
  }
  const result = await sendOutboundMessage({
    conversation: input.conversation,
    subject: input.subject,
    bodyText: input.bodyText,
    purpose: input.purpose,
    agentKey: 'sales',
  })
  return result.message ?? null
}

export interface SalesTurnInput {
  conversation: any
  customer: any
  latestMessage: any
  messages: any[]
}

/**
 * The Sales Agent decides the next commercial step. Prices are always applied
 * by the backend from approved records — the AI never sets an amount.
 */
export async function handleSalesTurn(input: SalesTurnInput): Promise<{ handled: boolean; status: string }> {
  const { conversation, customer, latestMessage, messages } = input
  const catalog = await getActiveCatalog()
  const catalogPrompt = await getCatalogPrompt()
  const policies = await getActivePolicyText()
  const knowledge = await getBusinessKnowledge()
  const openDeal = await findOpenDeal(String(customer._id), String(conversation._id))

  const userPrompt = [
    `Customer: ${customer.name} <${customer.email}>`,
    `Free sample used: ${customer.sampleUsed ? 'yes' : 'no'}`,
    '',
    'Approved catalog:',
    catalogPrompt,
    '',
    openDeal
      ? `Open deal: status=${openDeal.status}; package=${openDeal.packageKey ?? (openDeal.custom ? 'custom' : 'none')}; companies=${openDeal.companyCount}; offered price=${openDeal.agreedPrice?.amountMinor != null ? formatMoney(openDeal.agreedPrice.amountMinor, openDeal.agreedPrice.currency) : 'none'}; scope=${openDeal.scope}`
      : 'Open deal: none',
    '',
    'Conversation thread (oldest first):',
    formatThread(messages.slice(-10)),
    '',
    `Latest customer message: "${latestMessage?.bodyText ?? ''}"`,
    '',
    'Active policies:',
    policies,
    knowledge.length ? `\nBusiness knowledge:\n${knowledge.join('\n')}` : '',
  ].join('\n')

  const result = await runAgent({
    agentKey: 'sales',
    taskType: 'sales.turn',
    system: 'You are the Sales Agent. Review the conversation, catalog and open deal, then choose the single best next action. Return JSON only.',
    user: userPrompt,
    schema: SalesTurnSchema,
    relatedType: 'conversation',
    relatedId: String(conversation._id),
  })
  const out = result.data

  if (out.action === 'none') return { handled: false, status: 'none' }

  if (out.action === 'answer') {
    if (!out.message?.trim()) return { handled: false, status: 'empty_answer' }
    await sendSalesEmail({ conversation, purpose: 'sales_reply', bodyText: out.message })
    return { handled: true, status: 'answered' }
  }

  if (out.action === 'confirm_agreement') {
    if (!out.agreed || !openDeal || openDeal.status !== 'offer_presented' || openDeal.agreedPrice?.amountMinor == null) {
      if (!out.message?.trim()) return { handled: false, status: 'no_presented_offer' }
      await sendSalesEmail({ conversation, purpose: 'sales_reply', bodyText: out.message })
      return { handled: true, status: 'no_presented_offer' }
    }
    openDeal.agreement = {
      messageId: latestMessage?._id ?? null,
      text: (out.agreementText || latestMessage?.bodyText || '').slice(0, 2000),
      agreedAt: new Date(),
      recordedBy: 'sales',
      confirmedByAI: true,
    } as any
    openDeal.status = 'agreed'
    await openDeal.save()
    conversation.followUpStopReason = 'converted'
    await conversation.save()
    await audit({
      actorType: 'agent',
      actorName: 'Sales Agent',
      action: 'deal.agreed',
      entityType: 'deal',
      entityId: String(openDeal._id),
      summary: `Customer accepted ${openDeal.agreedPrice.packageName ?? 'offer'} at ${formatMoney(openDeal.agreedPrice.amountMinor, openDeal.agreedPrice.currency)}`,
    })
    await emitEvent({
      type: 'deal.agreed',
      entityType: 'deal',
      entityId: String(openDeal._id),
      payload: { dealId: String(openDeal._id) },
      idempotencyKey: `deal.agreed:${openDeal._id}`,
    })
    await sendSalesEmail({
      conversation,
      purpose: 'agreement_confirmation',
      bodyText:
        out.message?.trim() ||
        `Thank you — we've recorded your acceptance of the ${openDeal.agreedPrice.packageName ?? 'offer'} at ${formatMoney(openDeal.agreedPrice.amountMinor, openDeal.agreedPrice.currency)}. Your order is being created and a secure payment link will be sent in a separate email.`,
    })
    return { handled: true, status: 'agreement_recorded' }
  }

  if (out.action === 'custom_quote_request') {
    const count = Number.isFinite(Number(out.companyCount)) && Number(out.companyCount) >= 1 ? Math.floor(Number(out.companyCount)) : openDeal?.companyCount ?? 0
    if (!count) {
      // Not enough information for a quote; ask the customer for the company count.
      const ask = out.message?.trim() || 'Happy to put together a tailored quote — how many companies would you like covered, and in which industries and locations?'
      await sendSalesEmail({ conversation, purpose: 'sales_reply', bodyText: ask })
      return { handled: true, status: 'clarification_needed' }
    }
    const requirements = normalizeRequirements({
      industries: out.requirements?.industries ?? openDeal?.requirements?.industries ?? [],
      geographies: out.requirements?.geographies ?? openDeal?.requirements?.geographies ?? [],
      targetProfile: out.requirements?.targetProfile ?? openDeal?.requirements?.targetProfile ?? '',
      notes: openDeal?.requirements?.notes ?? '',
    })
    const scope = (out.scope ?? openDeal?.scope ?? '').trim()
    let deal: any = openDeal
    if (!deal) {
      deal = await Deal.create({
        customerId: customer._id,
        conversationId: conversation._id,
        companyCount: count,
        custom: true,
        scope,
        requirements,
        status: 'quote_pending_approval',
        createdByAgent: 'sales',
      })
    } else {
      deal.companyCount = count
      deal.custom = true
      deal.scope = scope || deal.scope
      deal.requirements = requirements
      deal.status = 'quote_pending_approval'
    }
    if (deal.quoteApprovalId) {
      const existingApproval = await ApprovalRequest.findById(deal.quoteApprovalId).lean() as any
      if (existingApproval && existingApproval.status === 'pending') {
        await sendSalesEmail({
          conversation,
          purpose: 'custom_quote_pending',
          bodyText: out.message?.trim() || 'Thanks — our team is reviewing a tailored quote for your requirements and will come back to you shortly.',
        })
        return { handled: true, status: 'approval_pending' }
      }
    }
    const approval = await createApprovalRequest({
      type: 'custom_quote',
      title: `Custom quote — ${customer.name} (${count} companies)`,
      reason: out.approvalReason || out.message || 'Requirements do not match an approved package',
      relatedType: 'deal',
      relatedId: String(deal._id),
      requestedBy: 'sales',
      payload: {
        dealId: String(deal._id),
        conversationId: String(conversation._id),
        customerId: String(customer._id),
        companyCount: count,
        scope,
        currency: 'USD',
        requirements,
      },
    })
    deal.quoteApprovalId = approval._id
    await deal.save()
    await sendSalesEmail({
      conversation,
      purpose: 'custom_quote_pending',
      bodyText:
        out.message?.trim() ||
        `Thanks for the details. Your requirements go beyond our standard packages, so our team will prepare a tailored quote for ${count} companies and get back to you shortly.`,
    })
    return { handled: true, status: 'approval_requested' }
  }

  // offer
  const pkg: any = out.packageKey ? catalog.find((p: any) => p.key === String(out.packageKey).toLowerCase()) : null
  if (!pkg) {
    // The agent proposed a package that is not in the approved catalog: refuse to quote a price.
    const safeReply = 'Thanks for your interest — let me confirm the right scope and come back to you with accurate pricing.'
    await sendSalesEmail({ conversation, purpose: 'sales_reply', bodyText: safeReply })
    await notifyCeo({
      type: 'agent_blocked',
      priority: 'important',
      title: 'Sales Agent referenced an unapproved package',
      body: `The Sales Agent tried to offer package "${out.packageKey ?? 'unknown'}" which is not in the approved catalog. No price was sent.`,
      link: '/ceo/approvals',
      dedupeKey: `sales.unapproved:${conversation._id}:${out.packageKey ?? 'none'}`,
    })
    return { handled: true, status: 'unapproved_package_blocked' }
  }
  const price: any = pkg.activePrice
  const requirements = normalizeRequirements({
    industries: out.requirements?.industries ?? openDeal?.requirements?.industries ?? [],
    geographies: out.requirements?.geographies ?? openDeal?.requirements?.geographies ?? [],
    targetProfile: out.requirements?.targetProfile ?? openDeal?.requirements?.targetProfile ?? '',
    notes: openDeal?.requirements?.notes ?? '',
  })
  const scope = (out.scope ?? pkg.description ?? '').trim()
  const snapshot = {
    packageId: pkg._id,
    name: pkg.name,
    companyCount: pkg.companyCount,
    priceVersionId: price._id,
    amountMinor: price.amountMinor,
    currency: price.currency,
    terms: price.terms,
  }
  let deal: any = openDeal
  if (!deal) {
    deal = await Deal.create({
      customerId: customer._id,
      conversationId: conversation._id,
      packageId: pkg._id,
      packageKey: pkg.key,
      custom: false,
      companyCount: pkg.companyCount,
      scope,
      requirements,
      status: 'offer_presented',
      agreedPrice: {
        amountMinor: price.amountMinor,
        currency: price.currency,
        priceVersionId: price._id,
        packageName: pkg.name,
        packageSnapshot: snapshot,
        terms: price.terms,
      },
      createdByAgent: 'sales',
      expiresAt: new Date(Date.now() + 14 * 24 * 3600_000),
    })
  } else {
    deal.packageId = pkg._id
    deal.packageKey = pkg.key
    deal.custom = false
    deal.companyCount = pkg.companyCount
    deal.scope = scope
    deal.requirements = requirements
    deal.status = 'offer_presented'
    deal.agreedPrice = {
      amountMinor: price.amountMinor,
      currency: price.currency,
      priceVersionId: price._id,
      packageName: pkg.name,
      packageSnapshot: snapshot,
      terms: price.terms,
    } as any
    deal.expiresAt = new Date(Date.now() + 14 * 24 * 3600_000)
    await deal.save()
  }
  const offerBody =
    out.message?.trim() ||
    `Here is our ${pkg.name}: evidence-based profiles of ${pkg.companyCount} companies, delivered as a PDF report. Price: ${formatMoney(price.amountMinor, price.currency)}. ${price.terms || ''}\n\nIf you'd like to proceed, reply to confirm and we'll send a secure payment link.`
  const sent = await sendSalesEmail({ conversation, purpose: 'offer', bodyText: offerBody })
  if (sent?._id) {
    deal.offerMessageId = sent._id
    await deal.save()
  }
  conversation.salesHandoffAt = conversation.salesHandoffAt ?? new Date()
  await conversation.save()
  await audit({
    actorType: 'agent',
    actorName: 'Sales Agent',
    action: 'deal.offer_presented',
    entityType: 'deal',
    entityId: String(deal._id),
    summary: `Offered ${pkg.name} at ${formatMoney(price.amountMinor, price.currency)}`,
  })
  return { handled: true, status: 'offer_presented' }
}

// ---------------------------------------------------------------------------
// CEO custom quote approval continuation
// ---------------------------------------------------------------------------

export async function onCustomQuoteApproved(approval: any, actor: { id: string; name: string }) {
  const payload = approval.payload ?? {}
  const deal = await Deal.findById(payload.dealId)
  if (!deal) throw new NotFoundError('Deal not found for this approval')
  const customer = await Customer.findById(deal.customerId).lean() as any
  if (!customer) throw new NotFoundError('Customer not found for this deal')

  let conversation: any = null
  if (payload.conversationId) {
    conversation = await Conversation.findById(payload.conversationId)
  }
  if (!conversation) {
    conversation = await Conversation.findOne({ customerId: customer._id }).sort({ createdAt: -1 })
  }

  if (approval.status === 'rejected') {
    deal.status = 'declined'
    await deal.save()
    if (conversation) {
      await sendSalesEmail({
        conversation,
        purpose: 'quote_rejected',
        bodyText:
          'Thank you for your patience while we reviewed your request. Unfortunately we are not able to offer that scope at this time. If you would like, we can prepare a quote for one of our standard packages instead.',
      })
    }
    await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'custom_quote.rejected', entityType: 'deal', entityId: String(deal._id), summary: 'Custom quote rejected; deal declined' })
    return
  }

  const amountMinor = Number(payload.approvedAmountMinor)
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new ValidationError('The approved amount must be a positive integer in minor units')
  }
  const currency = String(payload.currency ?? 'USD').toUpperCase()
  const companyCount = Number(payload.companyCount ?? deal.companyCount)
  if (!Number.isInteger(companyCount) || companyCount < 1) throw new ValidationError('Company count is invalid on the approval')

  // A custom quote gets its own internal package + approved price version so orders keep a clean snapshot.
  const pkg = await Package.create({
    key: `custom-${String(deal._id)}`,
    name: `Custom report — ${companyCount} companies`,
    description: payload.scope ?? deal.scope ?? 'Custom scope approved by the CEO',
    companyCount,
    deliverables: ['Evidence-based company report (PDF)'],
    status: 'active',
    custom: true,
  })
  const price = await PriceVersion.create({
    packageId: pkg._id,
    version: 1,
    amountMinor,
    currency,
    terms: 'Custom quote approved by the CEO. Payment in advance. Delivered as a PDF within 3 business days of verified payment.',
    notes: `Approved from request ${approval._id} by ${actor.name}`,
    status: 'approved',
    approvedBy: actor.name,
    approvedAt: new Date(),
    effectiveAt: new Date(),
  })
  const snapshot = {
    packageId: pkg._id,
    name: pkg.name,
    companyCount,
    priceVersionId: price._id,
    amountMinor,
    currency,
    terms: price.terms,
  }
  deal.packageId = pkg._id as any
  deal.packageKey = pkg.key
  deal.custom = true
  deal.companyCount = companyCount
  deal.status = 'offer_presented'
  deal.agreedPrice = {
    amountMinor,
    currency,
    priceVersionId: price._id as any,
    packageName: pkg.name,
    packageSnapshot: snapshot,
    terms: price.terms,
  } as any
  deal.expiresAt = new Date(Date.now() + 7 * 24 * 3600_000)
  await deal.save()

  if (conversation) {
    const sent = await sendSalesEmail({
      conversation,
      purpose: 'custom_quote',
      subject: `Your tailored Skyline AI quote (${companyCount} companies)`,
      bodyText: `Thank you for your patience. We've prepared a tailored quote for your requirements:\n\nScope: ${payload.scope || deal.scope || 'Custom research'}\nCompanies: ${companyCount}\nPrice: ${formatMoney(amountMinor, currency)}\nDelivery: PDF report within 3 business days of verified payment.\n\nIf you'd like to proceed, reply to confirm and we'll send a secure payment link.`,
    })
    if (sent?._id) {
      deal.offerMessageId = sent._id
      await deal.save()
    }
  }
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'custom_quote.approved', entityType: 'deal', entityId: String(deal._id), summary: `Custom quote approved at ${formatMoney(amountMinor, currency)} for ${companyCount} companies` })
}

export { findOpenDeal, normalizeRequirements }
