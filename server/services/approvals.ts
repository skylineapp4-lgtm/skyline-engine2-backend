import { ApprovalRequest } from '../models'
import { ConflictError, NotFoundError, ValidationError } from '../core/errors'
import { audit } from './audit'
import { notifyCeo } from './notifications'

export interface ApprovalInput {
  type: 'custom_quote' | 'discount' | 'refund' | 'cancellation' | 'manual_delivery' | 'other'
  title: string
  reason?: string
  relatedType?: string | null
  relatedId?: string | null
  requestedBy?: string
  payload?: Record<string, unknown>
  evidence?: unknown
  financialEffect?: { amountMinor?: number | null; currency?: string | null }
}

export async function createApprovalRequest(input: ApprovalInput, notify = true) {
  const request = await ApprovalRequest.create({
    type: input.type,
    title: input.title,
    reason: input.reason ?? '',
    relatedType: input.relatedType ?? null,
    relatedId: input.relatedId ?? null,
    requestedBy: input.requestedBy ?? 'central_manager',
    payload: input.payload ?? {},
    evidence: input.evidence ?? null,
    financialEffect: {
      amountMinor: input.financialEffect?.amountMinor ?? null,
      currency: input.financialEffect?.currency ?? null,
    },
    status: 'pending',
  })
  await audit({
    actorType: 'agent',
    actorName: input.requestedBy ?? 'central_manager',
    action: 'approval.requested',
    entityType: 'approval',
    entityId: String(request._id),
    summary: `${input.title}`,
  })
  if (notify) {
    await notifyCeo({
      type: 'approval_requested',
      priority: 'important',
      title: `Approval needed: ${input.title}`,
      body: input.reason ?? '',
      link: '/ceo/approvals',
      entity: { type: 'approval', id: String(request._id) },
      dedupeKey: `approval:${request._id}`,
    })
  }
  return request.toObject()
}

export async function listApprovals(filter: { status?: string } = {}) {
  const query: Record<string, unknown> = {}
  if (filter.status) query.status = filter.status
  return ApprovalRequest.find(query).sort({ createdAt: -1 }).limit(200).lean()
}

export async function decideApproval(
  actor: { id: string; name: string },
  id: string,
  input: { decision: 'approved' | 'rejected'; reason?: string; approvedAmountMinor?: number },
) {
  if (!['approved', 'rejected'].includes(input.decision)) throw new ValidationError('Decision must be approved or rejected')
  if (input.decision === 'rejected' && !input.reason?.trim()) {
    throw new ValidationError('A reason is required when rejecting a request')
  }
  const request = await ApprovalRequest.findById(id)
  if (!request) throw new NotFoundError('Approval request not found')
  if (request.status !== 'pending') throw new ConflictError('This request has already been decided')
  if (request.type === 'custom_quote' && input.decision === 'approved') {
    const amount = Number(input.approvedAmountMinor)
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new ValidationError('Enter the approved quote amount (a positive number of minor units) before approving a custom quote')
    }
    request.payload = { ...(request.payload as Record<string, unknown>), approvedAmountMinor: amount }
    request.markModified('payload')
  }
  request.status = input.decision
  request.decidedBy = actor.name
  request.decisionReason = input.reason?.trim() ?? ''
  request.decidedAt = new Date()
  await request.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: `approval.${input.decision}`,
    entityType: 'approval',
    entityId: String(request._id),
    summary: `${input.decision} ${request.title}`,
    metadata: { reason: request.decisionReason },
  })
  // Continue the workflow that was waiting on this decision.
  try {
    if (request.type === 'custom_quote') {
      const { onCustomQuoteApproved } = await import('./sales')
      await onCustomQuoteApproved(request.toObject(), actor)
    }
  } catch (err) {
    console.error('[v0] approval continuation failed:', (err as Error).message)
  }
  return request.toObject()
}
