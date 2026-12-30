import { randomToken } from '../core/crypto'
import {
  evaluatePaymentVerification,
  verifyPaystackSignature,
  webhookDedupeKey,
  type ProviderVerification,
} from '../core/payments'
import { ConflictError, ConfigError, NotFoundError, ValidationError } from '../core/errors'
import { getEnv, getMode } from '../config/env'
import { paystackConfig, paystackInitialize, paystackVerify } from '../integrations/paystack'
import { Customer, Order, Payment, PaymentAttempt, WebhookEvent } from '../models'
import { formatMoney } from '../../lib/money'
import { audit, systemAudit } from './audit'
import { emitEvent } from './events'
import { enqueue } from './jobs'
import { paymentModeGuard } from './live-guard'
import { notifyCeo } from './notifications'
import { setSetting } from './settings'
import { createSupportCase } from './support'

function callbackUrl(reference: string): string | undefined {
  const base = getEnv('FRONTEND_URL', getEnv('APP_BASE_URL'))
  if (!base) return undefined
  return `${base.replace(/\/+$/, '')}/payment-complete?reference=${encodeURIComponent(reference)}`
}

export async function initializeOrderPayment(
  orderId: string,
  opts: { actor?: string } = {},
): Promise<{ attempt: any; reused: boolean }> {
  const guard = await paymentModeGuard()
  if (!guard.ok) throw new ConfigError(`Payments are blocked: ${guard.reasons.join('; ')}`)

  const order = await Order.findById(orderId)
  if (!order) throw new NotFoundError('Order not found')
  if (order.status !== 'pending_payment') throw new ConflictError('This order is not awaiting payment')

  // Reuse a recent open attempt so repeat clicks don't create duplicate payment links.
  const recent = await PaymentAttempt.findOne({
    orderId: order._id,
    status: { $in: ['initialized', 'pending'] },
    initializedAt: { $gt: new Date(Date.now() - 60 * 60_000) },
  }).sort({ initializedAt: -1 })
  if (recent?.authorizationUrl) {
    return { attempt: recent.toObject(), reused: true }
  }

  const customer = await Customer.findById(order.customerId).lean() as any
  if (!customer?.email) throw new ConflictError('Customer has no email address for payment')

  const seq = (await PaymentAttempt.countDocuments({ orderId: order._id })) + 1
  const reference = `SKY-${order.orderNumber}-${seq}`
  const fxRate = Number(process.env.PAYSTACK_NGN_PER_USD || 0)
  const chargeInNgn = fxRate > 0 && order.packageSnapshot.currency === 'USD'
  const amountMinor = chargeInNgn ? Math.round(order.packageSnapshot.amountMinor * fxRate) : order.packageSnapshot.amountMinor
  const currency = chargeInNgn ? 'NGN' : order.packageSnapshot.currency
  if (!Number.isInteger(amountMinor) || amountMinor < 0) throw new ConflictError('Order amount is invalid')

  const init = await paystackInitialize({
    email: customer.email,
    amountMinor,
    currency,
    reference,
    callbackUrl: callbackUrl(reference),
    metadata: {
      orderId: String(order._id),
      customerId: String(customer._id),
      orderNumber: order.orderNumber,
    },
  })

  const attempt = await PaymentAttempt.create({
    orderId: order._id,
    customerId: customer._id,
    reference: init.reference || reference,
    amountMinor,
    currency,
    status: 'pending',
    authorizationUrl: init.authorizationUrl,
    accessCode: init.accessCode,
    provider: 'paystack',
    mode: getMode(),
    initializedBy: opts.actor ?? 'system',
    initializedAt: new Date(),
  })
  await audit({
    actorType: 'agent',
    actorName: opts.actor ?? 'system',
    action: 'payment.initialized',
    entityType: 'payment_attempt',
    entityId: String(attempt._id),
    summary: `Payment link initialized for ${order.orderNumber}: ${formatMoney(amountMinor, currency)} (${getMode()} mode)`,
  })
  await emitEvent({
    type: 'payment.initialized',
    entityType: 'payment_attempt',
    entityId: String(attempt._id),
    payload: { attemptId: String(attempt._id), orderId: String(order._id), reference: attempt.reference },
    idempotencyKey: `payment.initialized:${attempt._id}`,
  })
  return { attempt: attempt.toObject(), reused: false }
}

async function ensureOpenCaseForAttempt(input: {
  category: string
  priority: 'low' | 'normal' | 'high' | 'critical'
  title: string
  description: string
  customerId?: string | null
  orderId?: string | null
  paymentAttemptId?: string | null
  paymentId?: string | null
  dedupeKey: string
}) {
  const { SupportCase } = await import('../models')
  const existing = await SupportCase.findOne({
    paymentAttemptId: input.paymentAttemptId ?? null,
    category: input.category,
    status: { $nin: ['resolved', 'closed'] },
  }).lean()
  if (existing) return existing
  return createSupportCase({
    category: input.category,
    priority: input.priority,
    title: input.title,
    description: input.description,
    customerId: input.customerId ?? null,
    orderId: input.orderId ?? null,
    paymentAttemptId: input.paymentAttemptId ?? null,
    paymentId: input.paymentId ?? null,
    source: 'payment_verification',
    autoAssign: true,
    dedupeKey: input.dedupeKey,
  })
}

/**
 * Writes a verified payment and transitions its order exactly once. Safe to call
 * from webhooks, reconciliation, and retries concurrently: uniqueness on the
 * payment reference plus conditional order updates make it idempotent.
 */
export async function processVerifiedPayment(
  attempt: any,
  provider: ProviderVerification,
  source: string,
): Promise<{ status: 'verified'; payment: any; alreadyProcessed: boolean }> {
  const reference = attempt.reference
  const transactionId = String(provider.transactionId)

  let payment: any = await Payment.findOne({ reference })
  const alreadyProcessed = !!payment && attempt.status === 'verified'
  if (!payment) {
    try {
      payment = await Payment.create({
        orderId: attempt.orderId,
        customerId: attempt.customerId,
        attemptId: attempt._id,
        reference,
        providerTransactionId: transactionId,
        amountMinor: provider.amountMinor,
        currency: provider.currency.toUpperCase(),
        status: 'verified',
        provider: 'paystack',
        mode: attempt.mode,
        verifiedAt: new Date(),
        channel: provider.channel ?? null,
        paidAt: provider.paidAt ? new Date(provider.paidAt) : new Date(),
        gatewayResponse: provider.gatewayResponse ?? null,
        verificationSource: source,
        rawSummary: {
          providerStatus: provider.status,
          channel: provider.channel,
          paidAt: provider.paidAt,
          reference,
          transactionId,
        },
      })
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        payment = await Payment.findOne({ $or: [{ reference }, { providerTransactionId: transactionId }] })
      } else {
        throw err
      }
    }
  }
  if (!payment) throw new ConflictError('Payment record could not be reconciled')

  await PaymentAttempt.updateOne(
    { _id: attempt._id, status: { $ne: 'verified' } },
    {
      $set: {
        status: 'verified',
        providerTransactionId: transactionId,
        verifiedAt: new Date(),
        failureReason: null,
      },
    },
  )

  const order = await Order.findOneAndUpdate(
    { _id: attempt.orderId, status: 'pending_payment' },
    {
      $set: { status: 'paid', paidAt: new Date(payment.verifiedAt), paymentId: payment._id, delayReason: null },
      $push: { timeline: { status: 'paid', at: new Date(), note: 'Payment verified with Paystack' } },
    },
    { returnDocument: 'after' },
  )
  if (!order && !alreadyProcessed) {
    const current = await Order.findById(attempt.orderId).lean() as any
    if (current && current.status === 'cancelled') {
      await ensureOpenCaseForAttempt({
        category: 'duplicate_payment',
        priority: 'high',
        title: `Payment received for cancelled order ${current.orderNumber}`,
        description: `Reference ${reference} was paid after order ${current.orderNumber} was cancelled. The payment has been recorded but the order was not reactivated. A refund decision is required.`,
        customerId: String(attempt.customerId),
        orderId: String(current._id),
        paymentAttemptId: String(attempt._id),
        paymentId: String(payment._id),
        dedupeKey: `payment-on-cancelled:${reference}`,
      })
      await notifyCeo({
        type: 'payment_exception',
        priority: 'critical',
        title: `Payment received for cancelled order ${current.orderNumber}`,
        body: `Reference ${reference} (${formatMoney(provider.amountMinor, provider.currency)}) was paid after cancellation. A support case has been opened.`,
        link: `/ceo/payments`,
        dedupeKey: `payment-on-cancelled:${reference}`,
      })
    }
  }

  await emitEvent({
    type: 'payment.verified',
    entityType: 'payment',
    entityId: String(payment._id),
    payload: {
      paymentId: String(payment._id),
      orderId: String(attempt.orderId),
      attemptId: String(attempt._id),
      reference,
      mode: attempt.mode,
    },
    idempotencyKey: `payment.verified:${reference}`,
  })

  if (!alreadyProcessed) {
    await audit({
      actorType: 'webhook',
      actorName: source,
      action: 'payment.verified',
      entityType: 'payment',
      entityId: String(payment._id),
      summary: `Verified ${formatMoney(payment.amountMinor, payment.currency)} for reference ${reference} (${source})`,
    })
    if (attempt.mode === 'test') {
      // Evidence for the live-readiness checklist: a real test-mode verification succeeded.
      await setSetting('paystackWebhookTestPassedAt', new Date())
    }
    const orderDoc = order ?? (await Order.findById(attempt.orderId).lean())
    await notifyCeo({
      type: 'payment_verified',
      priority: 'important',
      title: `Payment verified${orderDoc ? ` for ${orderDoc.orderNumber}` : ''}`,
      body: `${formatMoney(payment.amountMinor, payment.currency)} verified with Paystack (${payment.mode} mode, source: ${source})${
        attempt.mode === 'test' ? '. Test mode: order preparation is not started automatically.' : ''
      }`,
      link: attempt.mode === 'live' ? `/ceo/orders/${attempt.orderId}` : '/ceo/payments',
      entity: { type: 'payment', id: String(payment._id) },
      dedupeKey: `payment.verified:${reference}`,
    })
  }

  return { status: 'verified', payment: payment.toObject ? payment.toObject() : payment, alreadyProcessed }
}

export type VerificationOutcome =
  | { status: 'verified'; payment: any; alreadyProcessed: boolean }
  | { status: 'unknown_reference' }
  | { status: 'not_found' }
  | { status: 'not_paid'; providerStatus: string }
  | { status: 'mismatch'; code: string; reason: string }
  | { status: 'error'; message: string }

export async function verifyPaymentByReference(
  reference: string,
  opts: { source: string } = { source: 'manual' },
): Promise<VerificationOutcome> {
  const attempt = await PaymentAttempt.findOne({ reference })
  if (!attempt) return { status: 'unknown_reference' }
  const existing = await Payment.findOne({ reference }).lean() as any
  if (existing && attempt.status === 'verified') {
    return { status: 'verified', payment: existing, alreadyProcessed: true }
  }
  if (attempt.status === 'mismatch') {
    return { status: 'mismatch', code: 'previously_flagged', reason: attempt.failureReason ?? 'Attempt already flagged as mismatched' }
  }

  let provider: ProviderVerification | null
  try {
    provider = await paystackVerify(reference)
  } catch (err) {
    return { status: 'error', message: (err as Error).message }
  }

  attempt.lastCheckedAt = new Date()
  if (!provider) {
    // The provider has no record of this reference: never treated as paid.
    if (['initialized', 'pending'].includes(attempt.status)) {
      attempt.status = 'abandoned'
      attempt.failureReason = 'Provider has no record of this reference'
    }
    await attempt.save()
    return { status: 'not_found' }
  }

  if (provider.status.toLowerCase() !== 'success') {
    const providerStatus = provider.status.toLowerCase()
    const map: Record<string, string> = {
      failed: 'failed',
      abandoned: 'abandoned',
      reversed: 'failed',
      ongoing: 'pending',
      pending: 'pending',
      processing: 'pending',
      queued: 'pending',
    }
    const next = map[providerStatus] ?? (attempt.status === 'initialized' ? 'pending' : attempt.status)
    if (attempt.status !== 'verified') {
      attempt.status = next
      if (next === 'failed' || next === 'abandoned') attempt.failureReason = `Provider status: ${provider.status}`
      await attempt.save()
    }
    return { status: 'not_paid', providerStatus: provider.status }
  }

  const decision = evaluatePaymentVerification(
    {
      reference: attempt.reference,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
      orderId: String(attempt.orderId),
      customerId: attempt.customerId ? String(attempt.customerId) : undefined,
    },
    provider,
  )
  if (!decision.ok) {
    attempt.status = 'mismatch'
    attempt.failureReason = decision.reason
    attempt.mismatchDetails = {
      code: decision.code,
      providerAmountMinor: provider.amountMinor,
      providerCurrency: provider.currency,
      providerReference: provider.reference,
      providerTransactionId: provider.transactionId,
      checkedAt: new Date(),
    }
    await attempt.save()
    await systemAudit('payment.mismatch', `Payment verification failed (${decision.code}): ${decision.reason}`, 'payment_attempt', String(attempt._id), { reference, code: decision.code })
    const order = await Order.findById(attempt.orderId).lean() as any
    await ensureOpenCaseForAttempt({
      category: decision.code === 'amount_mismatch' ? 'payment_amount_mismatch' : 'payment_dispute',
      priority: 'critical',
      title: `Payment verification mismatch (${decision.code}) for ${order?.orderNumber ?? reference}`,
      description: `Attempt reference ${reference} could not be verified automatically.\nReason: ${decision.reason}\nProvider reported: ${provider.amountMinor} ${provider.currency} (txn ${provider.transactionId}).\nExpected: ${attempt.amountMinor} ${attempt.currency}.\nThe order was NOT marked as paid.`,
      customerId: attempt.customerId ? String(attempt.customerId) : null,
      orderId: String(attempt.orderId),
      paymentAttemptId: String(attempt._id),
      dedupeKey: `payment-mismatch:${reference}:${decision.code}`,
    })
    await notifyCeo({
      type: 'payment_exception',
      priority: 'critical',
      title: `Payment mismatch for ${order?.orderNumber ?? reference}`,
      body: `${decision.reason}. Order left unpaid and a support case was opened.`,
      link: '/ceo/payments',
      dedupeKey: `payment-mismatch:${reference}:${decision.code}`,
    })
    return { status: 'mismatch', code: decision.code, reason: decision.reason }
  }

  const result = await processVerifiedPayment(attempt, provider, opts.source)
  return { status: 'verified', payment: result.payment, alreadyProcessed: result.alreadyProcessed }
}

export interface WebhookResult {
  accepted: boolean
  status: string
  reason?: string
}

export async function handlePaystackWebhook(rawBody: string, signature: string | undefined): Promise<WebhookResult> {
  const { webhookSecret } = paystackConfig()
  if (!webhookSecret) throw new ConfigError('Paystack webhook secret is not configured')

  let payload: any = null
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return { accepted: false, status: 'invalid_json', reason: 'Body was not valid JSON' }
  }

  const valid = verifyPaystackSignature(rawBody, signature, webhookSecret)
  const eventType = typeof payload?.event === 'string' ? payload.event : ''
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {}
  const reference = typeof data.reference === 'string' ? data.reference : null
  const providerEventId = eventType && data.id !== undefined ? `${eventType}:${String(data.id)}` : null
  const dedupeKey = webhookDedupeKey('paystack', providerEventId, rawBody)

  let record: any
  try {
    record = await WebhookEvent.create({
      provider: 'paystack',
      dedupeKey,
      providerEventId,
      eventType,
      reference,
      payload: rawBody.slice(0, 50_000),
      signatureValid: valid,
      status: valid ? 'received' : 'ignored',
      receivedAt: new Date(),
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      record = await WebhookEvent.findOne({ dedupeKey })
      if (!record) return { accepted: false, status: 'duplicate' }
      if (record.status === 'processed') return { accepted: true, status: 'duplicate_processed' }
      if (!record.signatureValid) return { accepted: false, status: 'invalid_signature' }
    } else {
      throw err
    }
  }

  if (!valid) {
    await audit({
      actorType: 'webhook',
      actorName: 'paystack',
      action: 'webhook.invalid_signature',
      entityType: 'webhook',
      entityId: String(record._id),
      summary: `Rejected Paystack webhook ${eventType || '(no event)'} with an invalid signature`,
    })
    return { accepted: false, status: 'invalid_signature', reason: 'Signature verification failed' }
  }

  const isPaymentEvent = eventType.startsWith('charge.') || eventType.startsWith('transaction.')
  if (!isPaymentEvent || !reference) {
    await WebhookEvent.updateOne({ _id: record._id }, { $set: { status: 'ignored', processedAt: new Date(), processingResult: { reason: 'not_a_reference_event' } } })
    return { accepted: true, status: 'ignored' }
  }

  await enqueue('payment.verify', {
    idempotencyKey: `webhook:${dedupeKey}`,
    payload: { dedupeKey, reference, eventType },
    maxAttempts: 6,
  })
  await WebhookEvent.updateOne({ _id: record._id }, { $set: { status: 'queued' } })
  await emitEvent({
    type: 'payment.webhook_received',
    entityType: 'webhook',
    entityId: String(record._id),
    payload: { dedupeKey, reference, eventType },
    idempotencyKey: `webhook.received:${dedupeKey}`,
  })
  return { accepted: true, status: 'queued' }
}

/** Job handler for `payment.verify`: always re-verifies with Paystack, never trusts the webhook body amount. */
export async function processWebhookVerification(payload: { dedupeKey: string; reference?: string | null }): Promise<{ result: string }> {
  const record = await WebhookEvent.findOne({ dedupeKey: payload.dedupeKey })
  if (!record) return { result: 'missing_event' }
  if (record.status === 'processed') return { result: 'already_processed' }
  if (!record.signatureValid) return { result: 'invalid_signature' }
  const reference = record.reference ?? payload.reference ?? null
  if (!reference) {
    await WebhookEvent.updateOne({ _id: record._id }, { $set: { status: 'ignored', processedAt: new Date() } })
    return { result: 'no_reference' }
  }
  if (record.attempts >= 1 && record.eventType && !record.eventType.includes('success')) {
    // Non-success events still re-verify the transaction; failures are recorded but never mark orders paid.
  }
  await WebhookEvent.updateOne({ _id: record._id }, { $inc: { attempts: 1 }, $set: { status: 'received' } })
  const outcome = await verifyPaymentByReference(reference, { source: `webhook:${record.eventType}` })
  if (outcome.status === 'error') {
    await WebhookEvent.updateOne({ _id: record._id }, { $set: { status: 'error', processingResult: outcome } })
    return { result: 'error' }
  }
  await WebhookEvent.updateOne(
    { _id: record._id },
    { $set: { status: 'processed', processedAt: new Date(), processingResult: summarizeOutcome(outcome) } },
  )
  return { result: outcome.status }
}

function summarizeOutcome(outcome: VerificationOutcome) {
  if (outcome.status === 'verified') {
    return { status: 'verified', reference: outcome.payment?.reference, amountMinor: outcome.payment?.amountMinor, currency: outcome.payment?.currency }
  }
  if (outcome.status === 'mismatch') return { status: 'mismatch', code: outcome.code, reason: outcome.reason }
  if (outcome.status === 'not_paid') return { status: 'not_paid', providerStatus: outcome.providerStatus }
  return outcome
}

/** Recovers from missed webhooks and interrupted transitions. Idempotent. */
export async function reconcilePayments(): Promise<{ checkedAttempts: number; recoveredOrders: number; queuedPreparations: number }> {
  const now = Date.now()
  const attempts = await PaymentAttempt.find({
    status: { $in: ['initialized', 'pending'] },
    initializedAt: { $lt: new Date(now - 5 * 60_000) },
    $or: [{ lastCheckedAt: null }, { lastCheckedAt: { $lt: new Date(now - 10 * 60_000) } }],
  })
    .sort({ initializedAt: 1 })
    .limit(25)
  let checkedAttempts = 0
  for (const attempt of attempts) {
    checkedAttempts += 1
    try {
      await verifyPaymentByReference(attempt.reference, { source: 'reconcile' })
    } catch (err) {
      console.error('[v0] reconcile attempt failed', attempt.reference, (err as Error).message)
    }
  }

  // Recovery: a payment exists but its order was never marked paid.
  let recoveredOrders = 0
  const recentPayments = await Payment.find({ verifiedAt: { $gt: new Date(now - 14 * 24 * 3600_000) } }).sort({ verifiedAt: -1 }).limit(100).lean()
  for (const payment of recentPayments as any[]) {
    const updated = await Order.findOneAndUpdate(
      { _id: payment.orderId, status: 'pending_payment' },
      {
        $set: { status: 'paid', paidAt: new Date(payment.verifiedAt), paymentId: payment._id, delayReason: null },
        $push: { timeline: { status: 'paid', at: new Date(), note: 'Payment verified (reconciled)' } },
      },
      { returnDocument: 'after' },
    )
    if (updated) {
      recoveredOrders += 1
      await emitEvent({
        type: 'payment.verified',
        entityType: 'payment',
        entityId: String(payment._id),
        payload: { paymentId: String(payment._id), orderId: String(payment.orderId), reference: payment.reference, mode: payment.mode },
        idempotencyKey: `payment.verified:${payment.reference}`,
      })
    }
  }

  // Recovery: paid orders whose preparation never got queued.
  let queuedPreparations = 0
  if (getMode() === 'live') {
    const stuck = await Order.find({ status: 'paid', paidAt: { $lt: new Date(now - 2 * 60_000) } }).limit(25).lean()
    for (const order of stuck as any[]) {
      const existing = await (await import('../models')).JobRecord.findOne({ idempotencyKey: `order.prepare:${order._id}` }).lean()
      if (!existing) {
        await enqueue('order.prepare', { idempotencyKey: `order.prepare:${order._id}`, payload: { orderId: String(order._id) } })
        queuedPreparations += 1
      }
    }
  }
  return { checkedAttempts, recoveredOrders, queuedPreparations }
}

export async function listPayments() {
  const payments = await Payment.find({}).sort({ verifiedAt: -1 }).limit(200).lean()
  const orderIds = (payments as any[]).map((p) => p.orderId)
  const orders = await Order.find({ _id: { $in: orderIds } }).lean()
  const byId = new Map((orders as any[]).map((o) => [String(o._id), o]))
  return (payments as any[]).map((p) => ({
    ...p,
    id: String(p._id),
    order: byId.get(String(p.orderId)) ? { id: String(byId.get(String(p.orderId))!._id), orderNumber: byId.get(String(p.orderId))!.orderNumber, status: byId.get(String(p.orderId))!.status } : null,
  }))
}

export async function listPaymentAttempts(filter: { status?: string } = {}) {
  const query: Record<string, unknown> = {}
  if (filter.status) query.status = filter.status
  const attempts = await PaymentAttempt.find(query).sort({ initializedAt: -1 }).limit(200).lean()
  const orderIds = (attempts as any[]).map((a) => a.orderId)
  const orders = await Order.find({ _id: { $in: orderIds } }).lean()
  const byId = new Map((orders as any[]).map((o) => [String(o._id), o]))
  const customerIds = (attempts as any[]).map((a) => a.customerId).filter(Boolean)
  const customers = await Customer.find({ _id: { $in: customerIds } }).lean()
  const customersById = new Map((customers as any[]).map((c) => [String(c._id), c]))
  return (attempts as any[]).map((a) => ({
    ...a,
    id: String(a._id),
    order: byId.get(String(a.orderId)) ? { id: String(byId.get(String(a.orderId))!._id), orderNumber: byId.get(String(a.orderId))!.orderNumber, status: byId.get(String(a.orderId))!.status } : null,
    customer: customersById.get(String(a.customerId)) ? { name: customersById.get(String(a.customerId))!.name, email: customersById.get(String(a.customerId))!.email } : null,
  }))
}

export async function listWebhookEvents() {
  return WebhookEvent.find({}).sort({ receivedAt: -1 }).limit(100).lean()
}

export async function getPaymentAttemptForReconcile(id: string) {
  const attempt = await PaymentAttempt.findById(id).lean() as any
  if (!attempt) throw new NotFoundError('Payment attempt not found')
  return attempt
}

export async function cancelUnpaidOrder(orderId: string, actor: { id: string; name: string }) {
  const order = await Order.findById(orderId)
  if (!order) throw new NotFoundError('Order not found')
  if (order.status !== 'pending_payment') {
    throw new ConflictError('Only orders awaiting payment can be cancelled here. Paid orders need a support case and refund decision.')
  }
  order.status = 'cancelled'
  order.timeline.push({ status: 'cancelled', at: new Date(), note: 'Cancelled before payment' } as any)
  await order.save()
  await PaymentAttempt.updateMany({ orderId: order._id, status: { $in: ['initialized', 'pending'] } }, { $set: { status: 'cancelled', failureReason: 'Order cancelled' } })
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'order.cancelled', entityType: 'order', entityId: String(order._id), summary: `Cancelled unpaid order ${order.orderNumber}` })
  return order.toObject()
}

export { ValidationError }
