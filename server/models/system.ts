import { Schema, model, models, type Model } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const counterSchema = new Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false },
)
export const Counter = (models.Counter as Model<{ _id: string; seq: number }>) || model('Counter', counterSchema)

const systemSettingSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    value: { type: Schema.Types.Mixed, default: null },
    description: { type: String, default: '' },
    updatedBy: { type: String, default: null },
  },
  opts,
)
export const SystemSetting = models.SystemSetting || model('SystemSetting', systemSettingSchema)

const integrationConfigSchema = new Schema(
  {
    name: { type: String, required: true, unique: true },
    label: { type: String, default: '' },
    status: {
      type: String,
      enum: ['not_configured', 'configured', 'unverified', 'verified', 'error'],
      default: 'not_configured',
    },
    lastCheckedAt: { type: Date, default: null },
    lastResult: { type: Schema.Types.Mixed, default: null },
    notes: { type: String, default: '' },
    contractVerifiedAt: { type: Date, default: null },
    contractVerifiedBy: { type: String, default: null },
  },
  opts,
)
export const IntegrationConfig = models.IntegrationConfig || model('IntegrationConfig', integrationConfigSchema)

const auditLogSchema = new Schema(
  {
    actorType: { type: String, enum: ['user', 'agent', 'system', 'webhook'], required: true },
    actorId: { type: String, default: null },
    actorName: { type: String, default: '' },
    action: { type: String, required: true, index: true },
    entityType: { type: String, default: null, index: true },
    entityId: { type: String, default: null, index: true },
    summary: { type: String, default: '' },
    metadata: { type: Schema.Types.Mixed, default: null },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
)
auditLogSchema.index({ createdAt: -1 })
// Audit records are append-only: block any modification or removal through the models.
for (const hook of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'replaceOne'] as const) {
  ;(auditLogSchema.pre as (h: string, fn: () => void) => void)(hook, () => {
    throw new Error('Audit records are append-only and cannot be modified or deleted')
  })
}
export const AuditLog = models.AuditLog || model('AuditLog', auditLogSchema)

const jobRecordSchema = new Schema(
  {
    type: { type: String, required: true, index: true },
    idempotencyKey: { type: String, required: true, unique: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ['queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled'],
      default: 'queued',
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    runAt: { type: Date, default: () => new Date(), index: true },
    lockedAt: { type: Date, default: null },
    lockedBy: { type: String, default: null },
    lastError: { type: String, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    finishedAt: { type: Date, default: null },
  },
  opts,
)
jobRecordSchema.index({ status: 1, runAt: 1 })
export const JobRecord = models.JobRecord || model('JobRecord', jobRecordSchema)

const eventRecordSchema = new Schema(
  {
    type: { type: String, required: true, index: true },
    idempotencyKey: { type: String, required: true, unique: true },
    entityType: { type: String, default: null },
    entityId: { type: String, default: null },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['pending', 'dispatched', 'failed'], default: 'pending' },
    dispatchedAt: { type: Date, default: null },
    error: { type: String, default: null },
  },
  opts,
)
export const EventRecord = models.EventRecord || model('EventRecord', eventRecordSchema)

const rateLimitSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    windowStart: { type: Date, required: true },
    count: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
)
rateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const RateLimit = models.RateLimit || model('RateLimit', rateLimitSchema)

const backupRecordSchema = new Schema(
  {
    type: { type: String, enum: ['backup', 'restore_test'], default: 'backup' },
    status: { type: String, enum: ['running', 'succeeded', 'failed', 'not_configured'], default: 'running' },
    startedAt: { type: Date, default: () => new Date() },
    finishedAt: { type: Date, default: null },
    sizeBytes: { type: Number, default: null },
    checksum: { type: String, default: null },
    location: { type: String, default: null },
    storageProvider: { type: String, default: null },
    encryption: { type: String, default: 'aes-256-gcm' },
    collections: { type: [String], default: [] },
    verification: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    triggeredBy: { type: String, default: 'scheduler' },
  },
  opts,
)
backupRecordSchema.index({ startedAt: -1 })
export const BackupRecord = models.BackupRecord || model('BackupRecord', backupRecordSchema)
