import { Schema, model, models } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const supportCaseSchema = new Schema(
  {
    caseNumber: { type: String, required: true, unique: true },
    category: { type: String, required: true, index: true },
    priority: { type: String, enum: ['low', 'normal', 'high', 'critical'], default: 'normal' },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment', default: null },
    paymentAttemptId: { type: Schema.Types.ObjectId, ref: 'PaymentAttempt', default: null },
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', default: null },
    reportId: { type: Schema.Types.ObjectId, ref: 'Report', default: null },
    status: {
      type: String,
      enum: ['new', 'assigned', 'in_progress', 'waiting_for_customer', 'waiting_for_internal_action', 'escalated', 'resolved', 'closed', 'reopened'],
      default: 'new',
      index: true,
    },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    assignedToName: { type: String, default: null },
    assignedBy: { type: String, default: null },
    assignedAt: { type: Date, default: null },
    createdBy: { type: String, default: 'system' },
    lastProgressAt: { type: Date, default: () => new Date() },
    lastStaleAlertAt: { type: Date, default: null },
    resolutionSummary: { type: String, default: null },
    customerOutcome: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reopenReason: { type: String, default: null },
    reopenedCount: { type: Number, default: 0 },
    escalationHistory: [
      {
        at: { type: Date, default: Date.now },
        by: String,
        reason: String,
        from: String,
        to: String,
      },
    ],
    aiSummary: { type: String, default: null },
    dedupeKey: { type: String, default: null },
  },
  opts,
)
supportCaseSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } })
supportCaseSchema.index({ status: 1, assignedTo: 1, updatedAt: -1 })
export const SupportCase = models.SupportCase || model('SupportCase', supportCaseSchema)

const supportCaseEventSchema = new Schema(
  {
    caseId: { type: Schema.Types.ObjectId, ref: 'SupportCase', required: true, index: true },
    type: { type: String, required: true },
    actor: {
      type: { type: String, enum: ['user', 'agent', 'system', 'customer'], default: 'system' },
      id: { type: String, default: null },
      name: { type: String, default: '' },
    },
    text: { type: String, default: '' },
    metadata: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
)
supportCaseEventSchema.index({ caseId: 1, createdAt: 1 })
export const SupportCaseEvent = models.SupportCaseEvent || model('SupportCaseEvent', supportCaseEventSchema)

const employeeWorkRecordSchema = new Schema(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, required: true },
    refType: { type: String, default: null },
    refId: { type: String, default: null },
    summary: { type: String, default: '' },
    metadata: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
)
employeeWorkRecordSchema.index({ employeeId: 1, createdAt: -1 })
export const EmployeeWorkRecord = models.EmployeeWorkRecord || model('EmployeeWorkRecord', employeeWorkRecordSchema)

const compensationRateSchema = new Schema(
  {
    name: { type: String, required: true },
    currency: { type: String, default: 'USD' },
    rules: [
      {
        priority: { type: String, enum: ['low', 'normal', 'high', 'critical'], required: true },
        amountMinor: { type: Number, required: true, min: 0 },
      },
    ],
    reopenPenaltyMinor: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['draft', 'active', 'archived'], default: 'active' },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    effectiveAt: { type: Date, default: () => new Date() },
    notes: { type: String, default: '' },
  },
  opts,
)
export const CompensationRate = models.CompensationRate || model('CompensationRate', compensationRateSchema)

const compensationReportSchema = new Schema(
  {
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    employeeName: { type: String, default: '' },
    lines: [
      {
        caseId: { type: Schema.Types.ObjectId, ref: 'SupportCase', required: true },
        caseNumber: String,
        title: String,
        priority: String,
        amountMinor: Number,
        reason: String,
        resolvedAt: Date,
      },
    ],
    totalMinor: { type: Number, default: 0 },
    currency: { type: String, default: 'USD' },
    status: { type: String, enum: ['draft', 'approved', 'rejected'], default: 'draft' },
    calculatedBy: { type: String, default: 'central_manager' },
    rateId: { type: Schema.Types.ObjectId, ref: 'CompensationRate', default: null },
    rateSnapshot: { type: Schema.Types.Mixed, default: null },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    decisionNote: { type: String, default: null },
    notes: { type: String, default: '' },
  },
  opts,
)
export const CompensationReport = models.CompensationReport || model('CompensationReport', compensationReportSchema)

const notificationSchema = new Schema(
  {
    recipientId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, required: true },
    priority: { type: String, enum: ['critical', 'important', 'normal'], default: 'normal' },
    title: { type: String, required: true },
    body: { type: String, default: '' },
    link: { type: String, default: null },
    entity: {
      type: { type: String, default: null },
      id: { type: String, default: null },
    },
    readAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    dedupeKey: { type: String, default: null },
  },
  opts,
)
notificationSchema.index({ recipientId: 1, readAt: 1, createdAt: -1 })
notificationSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } })
export const Notification = models.Notification || model('Notification', notificationSchema)

const messageThreadSchema = new Schema(
  {
    kind: { type: String, enum: ['direct', 'group'], default: 'direct' },
    title: { type: String, default: '' },
    participantIds: { type: [Schema.Types.ObjectId], default: [], index: true },
    directKey: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastMessageAt: { type: Date, default: null },
  },
  opts,
)
messageThreadSchema.index({ directKey: 1 }, { unique: true, partialFilterExpression: { directKey: { $type: 'string' } } })
export const MessageThread = models.MessageThread || model('MessageThread', messageThreadSchema)

const directMessageSchema = new Schema(
  {
    threadId: { type: Schema.Types.ObjectId, ref: 'MessageThread', required: true, index: true },
    senderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    senderName: { type: String, default: '' },
    senderRole: { type: String, default: '' },
    body: { type: String, required: true },
    readBy: [{ userId: { type: Schema.Types.ObjectId, ref: 'User' }, at: { type: Date, default: Date.now } }],
  },
  opts,
)
directMessageSchema.index({ threadId: 1, createdAt: 1 })
export const DirectMessage = models.DirectMessage || model('DirectMessage', directMessageSchema)

const memoryRecordSchema = new Schema(
  {
    layer: {
      type: String,
      enum: ['agent', 'business', 'customer', 'prospect', 'order', 'support'],
      required: true,
      index: true,
    },
    scopeId: { type: String, default: null },
    type: {
      type: String,
      enum: ['verified_fact', 'source_observation', 'ai_interpretation', 'hypothesis', 'human_policy', 'superseded'],
      required: true,
    },
    content: { type: String, required: true },
    source: { type: String, default: '' },
    author: {
      type: { type: String, enum: ['agent', 'user', 'system'], default: 'agent' },
      id: { type: String, default: null },
    },
    confidence: { type: Number, default: null },
    status: { type: String, enum: ['active', 'superseded', 'pending_review'], default: 'active' },
    supersededBy: { type: Schema.Types.ObjectId, ref: 'MemoryRecord', default: null },
    reviewStatus: { type: String, default: 'not_required' },
  },
  opts,
)
memoryRecordSchema.index({ layer: 1, scopeId: 1, createdAt: -1 })
export const MemoryRecord = models.MemoryRecord || model('MemoryRecord', memoryRecordSchema)

const policySchema = new Schema(
  {
    key: { type: String, required: true, index: true },
    version: { type: Number, required: true },
    title: { type: String, required: true },
    content: { type: String, required: true },
    status: { type: String, enum: ['active', 'draft', 'archived'], default: 'active' },
    approvedBy: { type: String, default: null },
    effectiveAt: { type: Date, default: () => new Date() },
    replacesVersion: { type: Number, default: null },
  },
  opts,
)
policySchema.index({ key: 1, version: 1 }, { unique: true })
export const Policy = models.Policy || model('Policy', policySchema)
