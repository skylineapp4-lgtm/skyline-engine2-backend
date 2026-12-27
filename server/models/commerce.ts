import { Schema, model, models } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const orderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    dealId: { type: Schema.Types.ObjectId, ref: 'Deal', default: null },
    packageSnapshot: {
      packageId: { type: Schema.Types.ObjectId, ref: 'Package', default: null },
      name: { type: String, required: true },
      companyCount: { type: Number, required: true },
      priceVersionId: { type: Schema.Types.ObjectId, ref: 'PriceVersion', default: null },
      amountMinor: { type: Number, required: true },
      currency: { type: String, required: true },
      terms: { type: String, default: '' },
    },
    requirements: {
      industries: { type: [String], default: [] },
      geographies: { type: [String], default: [] },
      targetProfile: { type: String, default: '' },
      notes: { type: String, default: '' },
      scope: { type: String, default: '' },
    },
    status: {
      type: String,
      enum: [
        'pending_payment',
        'paid',
        'in_preparation',
        'research_completed',
        'report_ready',
        'delivered',
        'needs_review',
        'cancelled',
      ],
      default: 'pending_payment',
      index: true,
    },
    paidAt: { type: Date, default: null },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment', default: null },
    researchJobId: { type: Schema.Types.ObjectId, ref: 'ResearchJob', default: null },
    reportId: { type: Schema.Types.ObjectId, ref: 'Report', default: null },
    deliveryId: { type: Schema.Types.ObjectId, ref: 'Delivery', default: null },
    dueAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    delayReason: { type: String, default: null },
    reviewReason: { type: String, default: null },
    timeline: [
      {
        status: String,
        at: { type: Date, default: Date.now },
        note: { type: String, default: '' },
      },
    ],
    createdBy: { type: String, default: 'system' },
  },
  opts,
)
orderSchema.index({ status: 1, createdAt: -1 })
export const Order = models.Order || model('Order', orderSchema)

const paymentAttemptSchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    reference: { type: String, required: true, unique: true },
    amountMinor: { type: Number, required: true },
    currency: { type: String, required: true },
    status: {
      type: String,
      enum: ['initialized', 'pending', 'verified', 'failed', 'abandoned', 'mismatch', 'cancelled'],
      default: 'initialized',
      index: true,
    },
    authorizationUrl: { type: String, default: null },
    accessCode: { type: String, default: null },
    provider: { type: String, default: 'paystack' },
    providerTransactionId: { type: String, default: null },
    mode: { type: String, enum: ['test', 'live'], required: true },
    initializedBy: { type: String, default: 'system' },
    initializedAt: { type: Date, default: () => new Date() },
    verifiedAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    failureReason: { type: String, default: null },
    mismatchDetails: { type: Schema.Types.Mixed, default: null },
  },
  opts,
)
export const PaymentAttempt = models.PaymentAttempt || model('PaymentAttempt', paymentAttemptSchema)

const paymentSchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    attemptId: { type: Schema.Types.ObjectId, ref: 'PaymentAttempt', default: null },
    reference: { type: String, required: true, unique: true },
    providerTransactionId: { type: String, default: null },
    amountMinor: { type: Number, required: true },
    currency: { type: String, required: true },
    status: { type: String, enum: ['verified'], default: 'verified' },
    provider: { type: String, default: 'paystack' },
    mode: { type: String, enum: ['test', 'live'], required: true },
    verifiedAt: { type: Date, default: () => new Date() },
    channel: { type: String, default: null },
    paidAt: { type: Date, default: null },
    gatewayResponse: { type: String, default: null },
    verificationSource: { type: String, default: 'webhook' },
    rawSummary: { type: Schema.Types.Mixed, default: null },
  },
  opts,
)
paymentSchema.index({ verifiedAt: -1 })
paymentSchema.index({ providerTransactionId: 1 }, { unique: true, partialFilterExpression: { providerTransactionId: { $type: 'string' } } })
export const Payment = models.Payment || model('Payment', paymentSchema)

const webhookEventSchema = new Schema(
  {
    provider: { type: String, default: 'paystack' },
    dedupeKey: { type: String, required: true, unique: true },
    providerEventId: { type: String, default: null },
    eventType: { type: String, default: '' },
    reference: { type: String, default: null, index: true },
    payload: { type: String, default: '' },
    signatureValid: { type: Boolean, default: false },
    status: { type: String, enum: ['received', 'queued', 'processed', 'ignored', 'error'], default: 'received' },
    processingResult: { type: Schema.Types.Mixed, default: null },
    receivedAt: { type: Date, default: () => new Date() },
    processedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
  },
  opts,
)
webhookEventSchema.index({ receivedAt: -1 })
export const WebhookEvent = models.WebhookEvent || model('WebhookEvent', webhookEventSchema)
