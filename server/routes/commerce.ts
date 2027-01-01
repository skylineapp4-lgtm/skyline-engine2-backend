import { Hono } from 'hono'
import { z } from 'zod'
import { randomToken } from '../core/crypto'
import { ConflictError, ForbiddenError, NotFoundError, RateLimitError } from '../core/errors'
import { can } from '../core/permissions'
import {
  Conversation,
  Customer,
  Message,
  Order,
  Prospect,
  SupportCase,
} from '../models'
import { clientInfo, ok, param, parseBody, requireCeo, requirePermission, type AppEnv } from '../http'
import { audit } from '../services/audit'
import { listApprovals, decideApproval } from '../services/approvals'
import { addSuppression, isSuppressed } from '../services/outbound'
import {
  getProspect,
  listProspects,
  rejectProspect,
  setProspectContact,
} from '../services/prospects'
import { enqueue } from '../services/jobs'
import { getSetting, getAllSettings, setSetting } from '../services/settings'
import { notifyUser } from '../services/notifications'
import {
  closeConversation,
  getConversationForUser,
  ingestInboundEmail,
  listConversations,
  queueManualFollowUp,
  sendManualReply,
  startProspectOutreach,
} from '../services/conversations'
import { requestSample } from '../services/research'
import {
  addPriceVersion,
  createManualDeal,
  createPackage,
  declineDeal,
  getActiveCatalog,
  getDeal,
  listDeals,
  listPackages,
  recordManualAgreement,
  updatePackage,
} from '../services/sales'
import {
  cancelUnpaidOrder,
  handlePaystackWebhook,
  initializeOrderPayment,
  listPaymentAttempts,
  listPayments,
  listWebhookEvents,
  reconcilePayments,
  verifyPaymentByReference,
} from '../services/payments'
import { sendPaymentLinkEmail } from '../services/conversations'
import { getOrderDetail, resendOrderDelivery, retryOrderWorkflow } from '../services/research'
import { consumeRateLimit } from '../services/rate-limit'
import { employeeAssignedCaseIds, employeeCanAccessCustomer } from '../services/support'

export const commerceRoutes = new Hono<AppEnv>()

async function employeeScopedIds(auth: { kind: string; userId: string; permissions: string[] }) {
  const caseIds = await employeeAssignedCaseIds(auth.userId)
  const cases = await SupportCase.find({ _id: { $in: caseIds } }).select('customerId orderId conversationId').lean()
  return {
    customerIds: Array.from(new Set((cases as any[]).map((c) => c.customerId).filter(Boolean).map(String))),
    orderIds: Array.from(new Set((cases as any[]).map((c) => c.orderId).filter(Boolean).map(String))),
    caseIds,
  }
}

// -------------------------------- Prospects --------------------------------

commerceRoutes.get('/prospects', requirePermission('prospects.read'), async (c) => {
  return ok(
    c,
    await listProspects({
      status: c.req.query('status'),
      search: c.req.query('search'),
      page: Number(c.req.query('page')) || 1,
      limit: Number(c.req.query('limit')) || 25,
    }),
  )
})

commerceRoutes.post('/prospects/run', requireCeo, requirePermission('prospects.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      industries: z.array(z.string()).optional(),
      geographies: z.array(z.string()).optional(),
      profile: z.string().optional(),
      limit: z.number().int().min(1).max(25).optional(),
    }),
  )
  const auth = c.get('auth')
  const target = { industries: body.industries ?? [], geographies: body.geographies ?? [], profile: body.profile ?? '' }
  if (target.industries.length || target.geographies.length || target.profile) {
    await setSetting('targetMarket', target, auth.user.name)
  }
  const job = await enqueue('prospect.run', {
    payload: { target: target.industries.length || target.profile ? target : undefined, limit: body.limit ?? 10, userId: auth.userId },
  })
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'prospecting.queued', summary: 'Prospecting run queued', metadata: { target, limit: body.limit ?? 10 } })
  return ok(c, { jobId: String(job._id), status: job.status }, 202)
})

commerceRoutes.get('/prospects/:id', requirePermission('prospects.read'), async (c) => ok(c, await getProspect(param(c, 'id'))))

commerceRoutes.post('/prospects/:id/reject', requireCeo, requirePermission('prospects.manage'), async (c) => {
  const body = await parseBody(c, z.object({ reason: z.string().min(1) }))
  const auth = c.get('auth')
  return ok(c, { prospect: await rejectProspect({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body.reason) })
})

commerceRoutes.post('/prospects/:id/contact', requireCeo, requirePermission('prospects.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      email: z.string().trim().max(254).optional(),
      phone: z.string().trim().max(40).optional(),
      contactName: z.string().trim().max(120).optional(),
      contactRole: z.string().trim().max(120).optional(),
      whatsapp: z.string().trim().max(40).optional(),
      sourceNote: z.string().max(500).optional(),
    }),
  )
  const auth = c.get('auth')
  return ok(c, { prospect: await setProspectContact({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body) })
})

commerceRoutes.post('/prospects/:id/outreach', requireCeo, requirePermission('prospects.manage'), async (c) => {
  return ok(c, await startProspectOutreach(param(c, 'id'), { trigger: 'ceo' }))
})

// -------------------------------- Customers --------------------------------

commerceRoutes.get('/customers', requirePermission('customers.read'), async (c) => {
  const auth = c.get('auth')
  const search = c.req.query('search')
  const query: Record<string, unknown> = {}
  if (auth.kind !== 'ceo') {
    const scoped = await employeeScopedIds(auth)
    query._id = { $in: scoped.customerIds }
  }
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    query.$or = [{ name: rx }, { email: rx }, { domain: rx }]
  }
  const customers = await Customer.find(query).sort({ createdAt: -1 }).limit(200).lean()
  return ok(c, { customers: (customers as any[]).map((x) => ({ ...x, id: String(x._id) })) })
})

commerceRoutes.get('/customers/:id', requirePermission('customers.read'), async (c) => {
  const auth = c.get('auth')
  const id = param(c, 'id')
  if (auth.kind !== 'ceo' && !(await employeeCanAccessCustomer(auth.userId, id))) throw new ForbiddenError('This customer is not linked to one of your assigned cases')
  const customer: any = await Customer.findById(id).lean()
  if (!customer) throw new NotFoundError('Customer not found')
  const [conversations, orders, cases, suppressed] = await Promise.all([
    Conversation.find({ customerId: id }).sort({ lastMessageAt: -1 }).limit(20).lean(),
    Order.find({ customerId: id }).sort({ createdAt: -1 }).limit(20).lean(),
    SupportCase.find({ customerId: id }).sort({ createdAt: -1 }).limit(20).lean(),
    isSuppressed(customer.email),
  ])
  return ok(c, {
    customer: { ...customer, id: String(customer._id) },
    conversations: (conversations as any[]).map((x) => ({ id: String(x._id), subject: x.subject, status: x.status, lastMessageAt: x.lastMessageAt })),
    orders: (orders as any[]).map((x) => ({ id: String(x._id), orderNumber: x.orderNumber, status: x.status, amountMinor: x.packageSnapshot?.amountMinor, currency: x.packageSnapshot?.currency, createdAt: x.createdAt })),
    cases: (cases as any[]).map((x) => ({ id: String(x._id), caseNumber: x.caseNumber, title: x.title, status: x.status, priority: x.priority })),
    suppressed,
  })
})

commerceRoutes.post('/customers', requireCeo, requirePermission('customers.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({ name: z.string().min(1), email: z.string().min(3), contactName: z.string().optional(), domain: z.string().optional(), country: z.string().optional() }),
  )
  const auth = c.get('auth')
  const customer = await Customer.create({
    name: body.name.trim(),
    email: body.email.trim().toLowerCase(),
    contactName: body.contactName ?? null,
    domain: body.domain ?? null,
    country: body.country ?? null,
    source: 'manual',
    createdBy: auth.user.name,
  })
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'customer.created', entityType: 'customer', entityId: String(customer._id), summary: `Created customer ${customer.name}` })
  return ok(c, { customer: customer.toObject() }, 201)
})

commerceRoutes.post('/customers/:id/sample', requireCeo, requirePermission('customers.manage'), async (c) => {
  const customer = await Customer.findById(param(c, 'id'))
  if (!customer) throw new NotFoundError('Customer not found')
  const result = await requestSample({ customer, triggeredBy: 'ceo' })
  if (result.status === 'ineligible') {
    const reasons: Record<string, string> = {
      sample_already_used: 'This customer has already received a free sample',
      not_enough_companies: 'At least 10 qualified prospects are needed before a sample can be generated — run prospecting first',
      recipient_suppressed: 'This customer is on the suppression list',
    }
    throw new ConflictError(reasons[result.reason ?? ''] ?? 'The sample cannot be sent right now')
  }
  return ok(c, result)
})

commerceRoutes.post('/customers/:id/suppress', requireCeo, requirePermission('customers.manage'), async (c) => {
  const body = await parseBody(c, z.object({ reason: z.string().optional() }))
  const customer: any = await Customer.findById(param(c, 'id')).lean()
  if (!customer) throw new NotFoundError('Customer not found')
  const auth = c.get('auth')
  await addSuppression(customer.email, { source: 'manual', reason: body.reason ?? `Added by ${auth.user.name}`, createdBy: auth.user.name })
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'suppression.added', entityType: 'customer', entityId: String(customer._id), summary: `Suppressed ${customer.email}` })
  return ok(c, { suppressed: true })
})

// ------------------------------ Conversations ------------------------------

commerceRoutes.get('/conversations', requirePermission('conversations.read'), async (c) => {
  const auth = c.get('auth')
  const list = await listConversations({ status: c.req.query('status') || undefined, search: c.req.query('search') || undefined })
  if (auth.kind === 'ceo') return ok(c, { conversations: list })
  const scoped = await employeeScopedIds(auth)
  return ok(c, { conversations: list.filter((conv: any) => conv.customerId && scoped.customerIds.includes(String(conv.customerId))) })
})

commerceRoutes.get('/conversations/:id', requirePermission('conversations.read'), async (c) => ok(c, await getConversationForUser(c.get('auth'), param(c, 'id'))))

commerceRoutes.post('/conversations/:id/reply', requirePermission('conversations.reply'), async (c) => {
  const body = await parseBody(c, z.object({ body: z.string().min(1).max(10000) }))
  return ok(c, await sendManualReply(c.get('auth'), param(c, 'id'), body.body))
})

commerceRoutes.post('/conversations/:id/followup', requireCeo, requirePermission('conversations.reply'), async (c) =>
  ok(c, await queueManualFollowUp(c.get('auth'), param(c, 'id'))),
)

commerceRoutes.post('/conversations/:id/close', requirePermission('conversations.reply'), async (c) => {
  const parsed = await parseBody(c, z.object({ reason: z.string().optional() }).catch({ reason: undefined })).catch(() => ({ reason: undefined }))
  return ok(c, await closeConversation(c.get('auth'), param(c, 'id'), parsed.reason ?? 'closed_manually'))
})

commerceRoutes.post('/conversations/:id/simulate-inbound', requireCeo, requirePermission('conversations.reply'), async (c) => {
  const body = await parseBody(c, z.object({ text: z.string().min(1).max(5000) }))
  const conversation: any = await Conversation.findById(param(c, 'id')).lean()
  if (!conversation) throw new NotFoundError('Conversation not found')
  const lastOutbound = await Message.findOne({ conversationId: conversation._id, direction: 'outbound', providerMessageId: { $ne: null } }).sort({ createdAt: -1 }).lean() as any
  const result = await ingestInboundEmail({
    fromEmail: conversation.participantEmail,
    fromName: conversation.participantName || undefined,
    subject: `Re: ${conversation.subject}`,
    text: body.text,
    messageId: `<sim-${randomToken(8)}@skyline.test>`,
    inReplyTo: lastOutbound?.providerMessageId ?? null,
    references: lastOutbound?.providerMessageId ? [lastOutbound.providerMessageId] : [],
    receivedAt: new Date(),
  })
  return ok(c, result, 201)
})

// --------------------------------- Packages --------------------------------

commerceRoutes.get('/packages', async (c) => {
  const auth = c.get('auth')
  return ok(c, { packages: await listPackages(auth.kind === 'ceo' ? c.req.query('all') === '1' : false), catalog: await getActiveCatalog() })
})

commerceRoutes.post('/packages', requireCeo, requirePermission('pricing.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      key: z.string().min(1),
      name: z.string().min(1),
      description: z.string().optional(),
      companyCount: z.number().int().min(1),
      deliverables: z.array(z.string()).optional(),
      amountMinor: z.number().int().min(0),
      currency: z.string().min(3).max(3),
      terms: z.string().optional(),
      order: z.number().optional(),
    }),
  )
  const auth = c.get('auth')
  return ok(c, { package: await createPackage({ id: auth.userId, name: auth.user.name }, body) }, 201)
})

commerceRoutes.patch('/packages/:id', requireCeo, requirePermission('pricing.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      name: z.string().optional(),
      description: z.string().optional(),
      deliverables: z.array(z.string()).optional(),
      status: z.enum(['draft', 'active', 'archived']).optional(),
    }),
  )
  const auth = c.get('auth')
  return ok(c, { package: await updatePackage({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body) })
})

commerceRoutes.post('/packages/:id/prices', requireCeo, requirePermission('pricing.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({ amountMinor: z.number().int().min(0), currency: z.string().min(3).max(3), terms: z.string().optional(), notes: z.string().optional() }),
  )
  const auth = c.get('auth')
  return ok(c, { price: await addPriceVersion({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body) }, 201)
})

// ---------------------------------- Deals ----------------------------------

commerceRoutes.get('/deals', requirePermission('deals.read'), async (c) => ok(c, { deals: await listDeals({ status: c.req.query('status') || undefined }) }))

commerceRoutes.get('/deals/:id', requirePermission('deals.read'), async (c) => ok(c, await getDeal(param(c, 'id'))))

commerceRoutes.post('/deals', requireCeo, requirePermission('deals.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      customerId: z.string().min(1),
      packageKey: z.string().optional(),
      companyCount: z.number().int().min(1).optional(),
      scope: z.string().optional(),
      requirements: z
        .object({ industries: z.array(z.string()).optional(), geographies: z.array(z.string()).optional(), targetProfile: z.string().optional(), notes: z.string().optional() })
        .optional(),
    }),
  )
  const auth = c.get('auth')
  return ok(c, { deal: await createManualDeal({ id: auth.userId, name: auth.user.name }, body) }, 201)
})

commerceRoutes.post('/deals/:id/agreement', requireCeo, requirePermission('deals.manage'), async (c) => {
  const body = await parseBody(c, z.object({ agreementText: z.string().min(1) }))
  const auth = c.get('auth')
  return ok(c, { deal: await recordManualAgreement({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body) })
})

commerceRoutes.post('/deals/:id/decline', requireCeo, requirePermission('deals.manage'), async (c) => {
  const body = await parseBody(c, z.object({ reason: z.string().min(1) }))
  const auth = c.get('auth')
  return ok(c, { deal: await declineDeal({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body.reason) })
})

// ---------------------------------- Orders ---------------------------------

commerceRoutes.get('/orders', requirePermission('orders.read'), async (c) => {
  const auth = c.get('auth')
  const query: Record<string, unknown> = {}
  if (c.req.query('status')) query.status = c.req.query('status')
  if (auth.kind !== 'ceo') {
    const scoped = await employeeScopedIds(auth)
    query._id = { $in: scoped.orderIds }
  }
  const orders = await Order.find(query).sort({ createdAt: -1 }).limit(200).lean()
  const customers = await Customer.find({ _id: { $in: (orders as any[]).map((o) => o.customerId) } }).select('name email').lean()
  const names = new Map((customers as any[]).map((x) => [String(x._id), x]))
  return ok(c, {
    orders: (orders as any[]).map((o) => ({
      id: String(o._id),
      orderNumber: o.orderNumber,
      status: o.status,
      customer: names.get(String(o.customerId)) ?? null,
      packageName: o.packageSnapshot?.name,
      companyCount: o.packageSnapshot?.companyCount,
      amountMinor: o.packageSnapshot?.amountMinor,
      currency: o.packageSnapshot?.currency,
      dueAt: o.dueAt,
      delayReason: o.delayReason,
      createdAt: o.createdAt,
      deliveredAt: o.deliveredAt,
    })),
  })
})

commerceRoutes.get('/orders/:id', requirePermission('orders.read'), async (c) => {
  const auth = c.get('auth')
  const id = param(c, 'id')
  const order = await Order.findById(id).select('customerId').lean() as any
  if (!order) throw new NotFoundError('Order not found')
  if (auth.kind !== 'ceo') {
    const linked = await SupportCase.exists({ assignedTo: auth.userId, orderId: id })
    if (!linked) throw new ForbiddenError('This order is not linked to one of your assigned cases')
  }
  return ok(c, await getOrderDetail(id))
})

commerceRoutes.post('/orders/:id/payment-link', requireCeo, requirePermission('payments.manage'), async (c) => {
  const order: any = await Order.findById(param(c, 'id')).lean()
  if (!order) throw new NotFoundError('Order not found')
  const auth = c.get('auth')
  const { attempt, reused } = await initializeOrderPayment(param(c, 'id'), { actor: auth.user.name })
  let email = 'reused'
  if (!reused) {
    const sent = await sendPaymentLinkEmail(order, attempt)
    email = sent.status
  }
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'order.payment_link', entityType: 'order', entityId: param(c, 'id'), summary: `Payment link ${reused ? 'reused' : 'created'} (${attempt.reference}); email: ${email}` })
  return ok(c, { reference: attempt.reference, authorizationUrl: attempt.authorizationUrl, amountMinor: attempt.amountMinor, currency: attempt.currency, mode: attempt.mode, reused, email })
})

commerceRoutes.post('/orders/:id/retry', requireCeo, requirePermission('orders.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, await retryOrderWorkflow(param(c, 'id'), { id: auth.userId, name: auth.user.name }))
})

commerceRoutes.post('/orders/:id/resend', requireCeo, requirePermission('deliveries.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, await resendOrderDelivery(param(c, 'id'), { id: auth.userId, name: auth.user.name }))
})

commerceRoutes.post('/orders/:id/cancel', requireCeo, requirePermission('orders.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, { order: await cancelUnpaidOrder(param(c, 'id'), { id: auth.userId, name: auth.user.name }) })
})

// --------------------------------- Payments --------------------------------

commerceRoutes.get('/payments', requirePermission('payments.read'), async (c) => {
  const auth = c.get('auth')
  const [payments, attempts] = await Promise.all([listPayments(), listPaymentAttempts()])
  if (auth.kind === 'ceo') return ok(c, { payments, attempts })
  const scoped = await employeeScopedIds(auth)
  const visibleAttempts = attempts.filter((a: any) => scoped.orderIds.includes(String(a.orderId)))
  const visibleOrderIds = new Set(visibleAttempts.map((a: any) => String(a.orderId)))
  return ok(c, { payments: payments.filter((p: any) => visibleOrderIds.has(String(p.orderId))), attempts: visibleAttempts })
})

commerceRoutes.post('/payments/attempts/:id/reconcile', requireCeo, requirePermission('payments.manage'), async (c) => {
  const attempt: any = await import('../models').then((m) => m.PaymentAttempt.findById(param(c, 'id')).lean())
  if (!attempt) throw new NotFoundError('Payment attempt not found')
  const auth = c.get('auth')
  const outcome = await verifyPaymentByReference(attempt.reference, { source: 'manual_reconcile' })
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'payment.reconciled', entityType: 'payment_attempt', entityId: String(attempt._id), summary: `Manual reconcile for ${attempt.reference}: ${outcome.status}` })
  return ok(c, { outcome })
})

commerceRoutes.post('/payments/verify', requireCeo, requirePermission('payments.manage'), async (c) => {
  const body = await parseBody(c, z.object({ reference: z.string().min(3) }))
  return ok(c, { outcome: await verifyPaymentByReference(body.reference.trim(), { source: 'manual_lookup' }) })
})

commerceRoutes.post('/payments/reconcile-all', requireCeo, requirePermission('payments.manage'), async (c) =>
  ok(c, await reconcilePayments()),
)

commerceRoutes.get('/webhooks/events', requireCeo, requirePermission('audit.read'), async (c) => ok(c, { events: await listWebhookEvents() }))

// -------------------------------- Approvals --------------------------------

commerceRoutes.get('/approvals', requireCeo, requirePermission('approvals.read'), async (c) => ok(c, { approvals: await listApprovals({ status: c.req.query('status') || undefined }) }))

commerceRoutes.post('/approvals/:id/decide', requireCeo, requirePermission('approvals.decide'), async (c) => {
  const body = await parseBody(
    c,
    z.object({ decision: z.enum(['approved', 'rejected']), reason: z.string().optional(), approvedAmountMinor: z.number().int().positive().optional() }),
  )
  const auth = c.get('auth')
  const approval = await decideApproval({ id: auth.userId, name: auth.user.name }, param(c, 'id'), body)
  return ok(c, { approval })
})

// ------------------------- Public Paystack webhook -------------------------

export const webhookRoutes = new Hono<AppEnv>()

webhookRoutes.post('/webhooks/paystack', async (c) => {
  const ip = clientInfo(c).ip ?? 'unknown'
  const limit = await consumeRateLimit(`paystack-webhook:${ip}`, 600, 60)
  if (!limit.allowed) throw new RateLimitError('Rate limit exceeded', limit.retryAfterSeconds)
  const raw = await c.req.text()
  const signature = c.req.header('x-paystack-signature')
  const result = await handlePaystackWebhook(raw, signature)
  if (!result.accepted) {
    return c.json({ ok: false, status: result.status, reason: result.reason }, result.status === 'invalid_signature' ? 401 : 400)
  }
  return c.json({ ok: true, status: result.status })
})

export { can, getSetting, getAllSettings, notifyUser, Prospect, requirePermission }
