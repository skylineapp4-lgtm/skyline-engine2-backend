import { Schema, model, models } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const agentSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    role: { type: String, required: true },
    description: { type: String, default: '' },
    instructions: { type: String, required: true },
    instructionsVersion: { type: Number, default: 1 },
    instructionsUpdatedBy: { type: String, default: 'system' },
    modelEnvVar: { type: String, required: true },
    modelOverride: { type: String, default: '' },
    allowedTools: { type: [String], default: [] },
    deniedActions: { type: [String], default: [] },
    allowedDataScopes: { type: [String], default: [] },
    approvalRequiredFor: { type: [String], default: [] },
    limits: {
      maxTokens: { type: Number, default: 1500 },
      timeoutMs: { type: Number, default: 45000 },
      maxAttempts: { type: Number, default: 2 },
    },
    status: { type: String, enum: ['active', 'paused'], default: 'active' },
    supervisedBy: { type: String, default: 'central_manager' },
    testCases: { type: [Schema.Types.Mixed], default: [] },
    lastRunAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    createdBy: { type: String, default: 'system' },
    updatedBy: { type: String, default: 'system' },
  },
  opts,
)
export const Agent = models.Agent || model('Agent', agentSchema)

const agentRunSchema = new Schema(
  {
    agentKey: { type: String, required: true, index: true },
    taskType: { type: String, required: true },
    trigger: { type: String, default: 'workflow' },
    status: { type: String, enum: ['running', 'succeeded', 'failed', 'skipped'], default: 'running' },
    model: { type: String, default: null },
    relatedType: { type: String, default: null },
    relatedId: { type: String, default: null },
    inputSummary: { type: String, default: '' },
    output: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    usage: { type: Schema.Types.Mixed, default: null },
    durationMs: { type: Number, default: null },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  opts,
)
agentRunSchema.index({ createdAt: -1 })
export const AgentRun = models.AgentRun || model('AgentRun', agentRunSchema)

const agentTaskSchema = new Schema(
  {
    agentKey: { type: String, required: true, index: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    type: { type: String, default: 'instruction' },
    status: {
      type: String,
      enum: ['queued', 'in_progress', 'waiting_approval', 'completed', 'failed', 'cancelled'],
      default: 'queued',
    },
    priority: { type: String, enum: ['low', 'normal', 'high', 'urgent'], default: 'normal' },
    relatedType: { type: String, default: null },
    relatedId: { type: String, default: null },
    createdBy: { type: String, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    dueAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  opts,
)
export const AgentTask = models.AgentTask || model('AgentTask', agentTaskSchema)

const agentMessageSchema = new Schema(
  {
    agentKey: { type: String, required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    direction: { type: String, enum: ['user', 'agent'], required: true },
    content: { type: String, required: true },
    runId: { type: Schema.Types.ObjectId, ref: 'AgentRun', default: null },
    model: { type: String, default: null },
  },
  opts,
)
agentMessageSchema.index({ agentKey: 1, userId: 1, createdAt: 1 })
export const AgentMessage = models.AgentMessage || model('AgentMessage', agentMessageSchema)

const approvalRequestSchema = new Schema(
  {
    type: {
      type: String,
      enum: ['custom_quote', 'discount', 'refund', 'cancellation', 'manual_delivery', 'other'],
      required: true,
    },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'withdrawn'], default: 'pending' },
    title: { type: String, required: true },
    reason: { type: String, default: '' },
    relatedType: { type: String, default: null },
    relatedId: { type: String, default: null },
    requestedBy: { type: String, default: 'central_manager' },
    payload: { type: Schema.Types.Mixed, default: {} },
    evidence: { type: Schema.Types.Mixed, default: null },
    financialEffect: {
      amountMinor: { type: Number, default: null },
      currency: { type: String, default: null },
    },
    decidedBy: { type: String, default: null },
    decisionReason: { type: String, default: null },
    decidedAt: { type: Date, default: null },
  },
  opts,
)
export const ApprovalRequest = models.ApprovalRequest || model('ApprovalRequest', approvalRequestSchema)
