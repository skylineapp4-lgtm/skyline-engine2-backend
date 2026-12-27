import { Schema, model, models } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const researchJobSchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true, unique: true },
    engine3JobId: { type: String, default: null, index: true },
    status: {
      type: String,
      enum: ['queued', 'submitted', 'running', 'completed', 'failed', 'needs_review'],
      default: 'queued',
      index: true,
    },
    request: { type: Schema.Types.Mixed, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    attempts: { type: Number, default: 0 },
    pollCount: { type: Number, default: 0 },
    submittedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    error: { type: String, default: null },
    validation: { type: Schema.Types.Mixed, default: null },
  },
  opts,
)
export const ResearchJob = models.ResearchJob || model('ResearchJob', researchJobSchema)

const reportSchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    type: { type: String, enum: ['order', 'sample'], default: 'order' },
    researchJobId: { type: Schema.Types.ObjectId, ref: 'ResearchJob', default: null },
    engine4ReportId: { type: String, default: null },
    status: {
      type: String,
      enum: ['queued', 'generating', 'generated', 'quality_passed', 'quality_failed'],
      default: 'queued',
      index: true,
    },
    artifact: {
      url: { type: String, default: null },
      bytes: { type: Buffer, default: null },
      sizeBytes: { type: Number, default: null },
      sha256: { type: String, default: null },
      mimeType: { type: String, default: 'application/pdf' },
      fileName: { type: String, default: 'skyline-report.pdf' },
    },
    quality: { type: Schema.Types.Mixed, default: null },
    attempts: { type: Number, default: 0 },
    pollCount: { type: Number, default: 0 },
    generatedAt: { type: Date, default: null },
    error: { type: String, default: null },
    provider: { type: String, default: 'engine4' },
  },
  opts,
)
export const Report = models.Report || model('Report', reportSchema)

const deliverySchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null, index: true },
    reportId: { type: Schema.Types.ObjectId, ref: 'Report', default: null },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    type: { type: String, enum: ['report', 'sample', 'followup'], default: 'report' },
    to: { type: String, required: true },
    subject: { type: String, default: '' },
    status: {
      type: String,
      enum: ['queued', 'sent', 'failed', 'needs_review', 'blocked_test_mode', 'suppressed'],
      default: 'queued',
    },
    providerMessageId: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
    error: { type: String, default: null },
    triggeredBy: { type: String, default: 'order_preparation' },
  },
  opts,
)
deliverySchema.index({ orderId: 1, type: 1 })
export const Delivery = models.Delivery || model('Delivery', deliverySchema)
