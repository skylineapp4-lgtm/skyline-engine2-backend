import { Schema, model, models } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const prospectSchema = new Schema(
  {
    companyName: { type: String, required: true },
    domain: { type: String, required: true },
    website: { type: String, required: true },
    dedupeKey: { type: String, required: true, unique: true },
    industry: { type: String, default: null },
    city: { type: String, default: null },
    country: { type: String, default: null },
    description: { type: String, default: null },
    fitReason: { type: String, default: null },
    contactEmail: { type: String, default: null },
    contactEmailSource: { type: String, default: null },
    contactEmailKind: { type: String, enum: ['organization_domain', 'freemail', null], default: null },
    contactName: { type: String, default: null },
    contactRole: { type: String, default: null },
    contactPhone: { type: String, default: null },
    contactPhoneRaw: { type: String, default: null },
    contactPhoneSource: { type: String, default: null },
    contactPhoneType: { type: String, enum: ['mobile', 'landline', 'unknown', null], default: null },
    whatsappNumber: { type: String, default: null },
    whatsappSource: { type: String, default: null },
    contacts: [
      {
        name: String,
        role: String,
        email: String,
        phone: String,
        whatsapp: String,
        sourceUrl: String,
        evidence: String,
      },
    ],
    pagesCrawled: { type: [String], default: [] },
    sourceUrls: { type: [String], default: [] },
    evidence: [
      {
        sourceUrl: String,
        snippet: String,
        retrievedAt: { type: Date, default: Date.now },
      },
    ],
    lastCheckedAt: { type: Date, default: null },
    qualificationStatus: {
      type: String,
      enum: [
        'discovered',
        'researching',
        'qualified',
        'rejected',
        'duplicate',
        'ready_for_conversation',
        'contacted',
        'responded',
        'opted_out',
      ],
      default: 'qualified',
    },
    qualificationScore: { type: Number, default: 0 },
    rejectionReason: { type: String, default: null },
    missingFields: { type: [String], default: [] },
    target: { type: Schema.Types.Mixed, default: null },
    createdByAgent: { type: String, default: 'prospecting' },
    handedOffAt: { type: Date, default: null },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
  },
  opts,
)
prospectSchema.index({ qualificationStatus: 1, createdAt: -1 })
export const Prospect = models.Prospect || model('Prospect', prospectSchema)

const customerSchema = new Schema(
  {
    name: { type: String, required: true },
    contactName: { type: String, default: null },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    domain: { type: String, default: null },
    country: { type: String, default: null },
    status: { type: String, enum: ['active', 'archived'], default: 'active' },
    source: { type: String, enum: ['prospect', 'inbound', 'manual'], default: 'manual' },
    sampleUsed: { type: Boolean, default: false },
    sampleUsedAt: { type: Date, default: null },
    prospectId: { type: Schema.Types.ObjectId, ref: 'Prospect', default: null },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: null },
  },
  opts,
)
export const Customer = models.Customer || model('Customer', customerSchema)

const conversationSchema = new Schema(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null, index: true },
    prospectId: { type: Schema.Types.ObjectId, ref: 'Prospect', default: null },
    subject: { type: String, default: '' },
    participantEmail: { type: String, required: true, index: true },
    participantName: { type: String, default: '' },
    status: {
      type: String,
      enum: ['open', 'waiting_customer', 'waiting_us', 'closed', 'escalated'],
      default: 'open',
    },
    lastMessageAt: { type: Date, default: null },
    lastInboundAt: { type: Date, default: null },
    lastOutboundAt: { type: Date, default: null },
    followUpCount: { type: Number, default: 0 },
    followUpStopReason: { type: String, default: null },
    intent: { type: String, default: null },
    salesHandoffAt: { type: Date, default: null },
    supportCaseId: { type: Schema.Types.ObjectId, ref: 'SupportCase', default: null },
    createdBy: { type: String, default: 'conversation' },
  },
  opts,
)
conversationSchema.index({ lastMessageAt: -1 })
export const Conversation = models.Conversation || model('Conversation', conversationSchema)

const messageSchema = new Schema(
  {
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true, index: true },
    direction: { type: String, enum: ['inbound', 'outbound'], required: true },
    from: { type: String, default: null },
    to: { type: [String], default: [] },
    subject: { type: String, default: '' },
    bodyText: { type: String, default: '' },
    providerMessageId: { type: String, default: null },
    inReplyTo: { type: String, default: null },
    references: { type: [String], default: [] },
    status: { type: String, enum: ['received', 'sent', 'failed', 'suppressed', 'blocked'], default: 'received' },
    purpose: { type: String, default: null },
    agentKey: { type: String, default: null },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    error: { type: String, default: null },
    sentAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    imapUid: { type: String, default: null },
  },
  opts,
)
messageSchema.index({ providerMessageId: 1 }, { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string' } } })
messageSchema.index({ conversationId: 1, createdAt: 1 })
export const Message = models.Message || model('Message', messageSchema)

const suppressionRecordSchema = new Schema(
  {
    email: { type: String, required: true, index: true, lowercase: true },
    scope: { type: String, enum: ['all', 'prospecting', 'followup'], default: 'all' },
    source: { type: String, default: 'customer_reply' },
    reason: { type: String, default: '' },
    active: { type: Boolean, default: true },
    createdBy: { type: String, default: 'system' },
  },
  opts,
)
export const SuppressionRecord = models.SuppressionRecord || model('SuppressionRecord', suppressionRecordSchema)

const packageSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    companyCount: { type: Number, required: true },
    deliverables: { type: [String], default: [] },
    status: { type: String, enum: ['draft', 'active', 'archived'], default: 'draft' },
    order: { type: Number, default: 0 },
    custom: { type: Boolean, default: false },
  },
  opts,
)
export const Package = models.Package || model('Package', packageSchema)

const priceVersionSchema = new Schema(
  {
    packageId: { type: Schema.Types.ObjectId, ref: 'Package', required: true, index: true },
    version: { type: Number, required: true },
    amountMinor: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true },
    terms: { type: String, default: '' },
    notes: { type: String, default: '' },
    status: { type: String, enum: ['draft', 'approved', 'retired'], default: 'approved' },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    effectiveAt: { type: Date, default: () => new Date() },
  },
  opts,
)
priceVersionSchema.index({ packageId: 1, version: 1 }, { unique: true })
export const PriceVersion = models.PriceVersion || model('PriceVersion', priceVersionSchema)

const dealSchema = new Schema(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', default: null },
    packageId: { type: Schema.Types.ObjectId, ref: 'Package', default: null },
    packageKey: { type: String, default: null },
    custom: { type: Boolean, default: false },
    companyCount: { type: Number, required: true, min: 1 },
    scope: { type: String, default: '' },
    requirements: {
      industries: { type: [String], default: [] },
      geographies: { type: [String], default: [] },
      targetProfile: { type: String, default: '' },
      notes: { type: String, default: '' },
    },
    status: {
      type: String,
      enum: ['open', 'requirements_gathered', 'quote_pending_approval', 'offer_presented', 'agreed', 'converted', 'declined', 'expired'],
      default: 'open',
    },
    agreedPrice: {
      amountMinor: { type: Number, default: null },
      currency: { type: String, default: null },
      priceVersionId: { type: Schema.Types.ObjectId, ref: 'PriceVersion', default: null },
      packageName: { type: String, default: null },
      packageSnapshot: { type: Schema.Types.Mixed, default: null },
      terms: { type: String, default: '' },
    },
    quoteApprovalId: { type: Schema.Types.ObjectId, ref: 'ApprovalRequest', default: null },
    agreement: {
      messageId: { type: Schema.Types.ObjectId, ref: 'Message', default: null },
      text: { type: String, default: '' },
      agreedAt: { type: Date, default: null },
      recordedBy: { type: String, default: null },
      confirmedByAI: { type: Boolean, default: false },
    },
    expectedDeliveryAt: { type: Date, default: null },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null },
    createdByAgent: { type: String, default: 'sales' },
    offerMessageId: { type: Schema.Types.ObjectId, ref: 'Message', default: null },
    expiresAt: { type: Date, default: null },
  },
  opts,
)
export const Deal = models.Deal || model('Deal', dealSchema)
