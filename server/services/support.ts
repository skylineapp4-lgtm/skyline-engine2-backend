import {
  Conversation,
  Customer,
  Delivery,
  EmployeeWorkRecord,
  Order,
  Payment,
  PaymentAttempt,
  Report,
  ResearchJob,
  SupportCase,
  SupportCaseEvent,
  User,
} from '../models'
import {
  ACTIVE_ORDER_STATUSES,
  OPEN_SUPPORT_STATUSES,
  SUPPORT_CASE_CATEGORIES,
  SUPPORT_PRIORITIES,
} from '../core/states'
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors'
import { can } from '../core/permissions'
import type { AuthContext } from './auth'
import { audit } from './audit'
import { nextCaseNumber } from './counters'
import { emitEvent } from './events'
import { notifyCeo, notifyUser } from './notifications'
import { getSetting } from './settings'

export type SupportCategory = (typeof SUPPORT_CASE_CATEGORIES)[number]
export type SupportPriority = (typeof SUPPORT_PRIORITIES)[number]

function isCeoLike(ctx: { permissions: string[] }): boolean {
  return can(ctx.permissions, 'support.assign') || ctx.permissions.includes('*')
}

async function appendCaseEvent(caseId: string, type: string, actor: { type: 'user' | 'agent' | 'system' | 'customer'; id?: string | null; name?: string }, text = '', metadata?: unknown) {
  await SupportCaseEvent.create({ caseId, type, actor: { type: actor.type, id: actor.id ?? null, name: actor.name ?? '' }, text, metadata: metadata ?? null })
}

export async function recordWork(employeeId: string, type: string, summary: string, refType?: string, refId?: string) {
  try {
    await EmployeeWorkRecord.create({ employeeId, type, summary: summary.slice(0, 500), refType: refType ?? null, refId: refId ?? null })
  } catch (err) {
    console.error('[v0] work record failed:', (err as Error).message)
  }
}

export interface CreateCaseInput {
  category: SupportCategory | string
  priority?: SupportPriority
  title: string
  description?: string
  customerId?: string | null
  orderId?: string | null
  paymentId?: string | null
  paymentAttemptId?: string | null
  conversationId?: string | null
  reportId?: string | null
  source?: string
  createdBy?: string
  autoAssign?: boolean
  dedupeKey?: string | null
}

export async function createSupportCase(input: CreateCaseInput): Promise<any> {
  const category = SUPPORT_CASE_CATEGORIES.includes(input.category as SupportCategory) ? input.category : 'other'
  const priority: SupportPriority = SUPPORT_PRIORITIES.includes((input.priority ?? 'normal') as SupportPriority)
    ? ((input.priority ?? 'normal') as SupportPriority)
    : 'normal'
  if (input.dedupeKey) {
    const existing = await SupportCase.findOne({ dedupeKey: input.dedupeKey }).lean()
    if (existing) return existing
  }
  let created: any
  try {
    created = await SupportCase.create({
      caseNumber: await nextCaseNumber(),
      category,
      priority,
      title: input.title.slice(0, 200),
      description: (input.description ?? '').slice(0, 8000),
      customerId: input.customerId ?? null,
      orderId: input.orderId ?? null,
      paymentId: input.paymentId ?? null,
      paymentAttemptId: input.paymentAttemptId ?? null,
      conversationId: input.conversationId ?? null,
      reportId: input.reportId ?? null,
      status: 'new',
      createdBy: input.createdBy ?? input.source ?? 'system',
      lastProgressAt: new Date(),
      dedupeKey: input.dedupeKey ?? null,
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000 && input.dedupeKey) {
      return SupportCase.findOne({ dedupeKey: input.dedupeKey }).lean()
    }
    throw err
  }
  await appendCaseEvent(String(created._id), 'created', { type: 'system', name: input.source ?? 'system' }, created.title, { category, priority })
  await audit({
    actorType: 'system',
    actorName: input.source ?? 'system',
    action: 'support_case.created',
    entityType: 'support_case',
    entityId: String(created._id),
    summary: `${created.caseNumber} (${category}, ${priority}): ${created.title}`,
  })
  if (priority === 'critical' || priority === 'high') {
    await notifyCeo({
      type: 'support_case_created',
      priority: priority === 'critical' ? 'critical' : 'important',
      title: `${priority === 'critical' ? 'Critical' : 'High priority'} support case ${created.caseNumber}`,
      body: created.title,
      link: `/ceo/support/${created._id}`,
      entity: { type: 'support_case', id: String(created._id) },
      dedupeKey: `case-created:${created._id}`,
    })
  }
  await emitEvent({
    type: 'support_case.created',
    entityType: 'support_case',
    entityId: String(created._id),
    payload: { caseId: String(created._id), autoAssign: input.autoAssign !== false },
    idempotencyKey: `support_case.created:${created._id}`,
  })
  return created.toObject()
}

export async function countOpenCasesFor(employeeId: string): Promise<number> {
  return SupportCase.countDocuments({ assignedTo: employeeId, status: { $in: OPEN_SUPPORT_STATUSES } })
}

export async function findEligibleEmployees(excludeIds: string[] = []): Promise<{ id: string; name: string; openCases: number }[]> {
  const capacity = Math.max(1, await getSetting('supportCaseCapacityPerEmployee'))
  const employees = await User.find({
    role: { $ne: 'ceo' },
    status: 'active',
    permissions: { $in: ['support.handle', '*'] },
    ...(excludeIds.length ? { _id: { $nin: excludeIds } } : {}),
  }).lean()
  const withLoad = await Promise.all(
    (employees as any[]).map(async (e) => ({ id: String(e._id), name: e.name as string, openCases: await countOpenCasesFor(String(e._id)) })),
  )
  return withLoad.filter((e) => e.openCases < capacity).sort((a, b) => a.openCases - b.openCases || a.name.localeCompare(b.name))
}

async function firstCeo(): Promise<any | null> {
  return User.findOne({ role: 'ceo', status: 'active' }).lean()
}

export async function escalateCaseToCeo(
  caseId: string,
  input: { reason: string; by: string; actor?: { type: 'user' | 'agent' | 'system'; id?: string | null; name?: string } },
): Promise<any> {
  const supportCase = await SupportCase.findById(caseId)
  if (!supportCase) throw new NotFoundError('Support case not found')
  if (['resolved', 'closed'].includes(supportCase.status)) throw new ConflictError('Resolved or closed cases cannot be escalated')
  const ceo = await firstCeo()
  const previousStatus = supportCase.status
  if (ceo) {
    supportCase.assignedTo = ceo._id as any
    supportCase.assignedToName = ceo.name
    supportCase.assignedBy = input.by
    supportCase.assignedAt = new Date()
  }
  supportCase.status = 'escalated'
  supportCase.lastProgressAt = new Date()
  supportCase.escalationHistory.push({
    at: new Date(),
    by: input.by,
    reason: input.reason,
    from: previousStatus,
    to: 'escalated',
  } as any)
  await supportCase.save()
  await appendCaseEvent(String(supportCase._id), 'escalated', input.actor ?? { type: 'agent', name: input.by }, input.reason)
  await audit({
    actorType: input.actor?.type ?? 'agent',
    actorId: input.actor?.id ?? null,
    actorName: input.actor?.name ?? input.by,
    action: 'support_case.escalated',
    entityType: 'support_case',
    entityId: String(supportCase._id),
    summary: `${supportCase.caseNumber} escalated to CEO: ${input.reason}`,
  })
  await notifyCeo({
    type: 'support_case_escalated',
    priority: 'critical',
    title: `${supportCase.caseNumber} escalated: ${supportCase.title}`,
    body: input.reason,
    link: `/ceo/support/${supportCase._id}`,
    entity: { type: 'support_case', id: String(supportCase._id) },
    dedupeKey: `case-escalated:${supportCase._id}:${supportCase.escalationHistory.length}`,
  })
  await emitEvent({
    type: 'support_case.escalated',
    entityType: 'support_case',
    entityId: String(supportCase._id),
    payload: { caseId: String(supportCase._id), reason: input.reason },
    idempotencyKey: `support_case.escalated:${supportCase._id}:${supportCase.escalationHistory.length}`,
  })
  return supportCase.toObject()
}

export async function assignSupportCase(
  caseId: string,
  opts: {
    actorType?: 'user' | 'agent' | 'system'
    actorId?: string | null
    actorName: string
    reason?: string
    preferredEmployeeId?: string | null
  },
): Promise<{ assigned: boolean; escalated?: boolean; assignedTo?: string | null; reason: string }> {
  const supportCase = await SupportCase.findById(caseId)
  if (!supportCase) throw new NotFoundError('Support case not found')
  if (['resolved', 'closed'].includes(supportCase.status)) {
    throw new ConflictError('Resolved or closed cases cannot be assigned')
  }
  const capacity = Math.max(1, await getSetting('supportCaseCapacityPerEmployee'))
  let target: { id: string; name: string } | null = null
  if (opts.preferredEmployeeId) {
    const employee = await User.findOne({ _id: opts.preferredEmployeeId, status: 'active' }).lean() as any
    if (!employee) throw new ValidationError('Selected employee is not active')
    if (!can(employee.permissions ?? [], 'support.handle') && employee.role !== 'ceo') {
      throw new ValidationError('Selected employee is not eligible to handle support cases (missing support.handle permission)')
    }
    if (employee.role !== 'ceo') {
      const open = await countOpenCasesFor(String(employee._id))
      if (open >= capacity) throw new ConflictError(`${employee.name} is at capacity (${open}/${capacity} open cases)`)
    }
    target = { id: String(employee._id), name: employee.name }
  } else {
    const eligible = await findEligibleEmployees()
    if (eligible.length === 0) {
      const reason = 'No eligible active employee with capacity is available'
      await escalateCaseToCeo(caseId, { reason, by: opts.actorName, actor: { type: opts.actorType ?? 'agent', id: opts.actorId ?? null, name: opts.actorName } })
      return { assigned: false, escalated: true, assignedTo: null, reason }
    }
    target = { id: eligible[0].id, name: eligible[0].name }
  }

  const previousStatus = supportCase.status
  const previousAssignee = supportCase.assignedToName
  supportCase.assignedTo = target.id as any
  supportCase.assignedToName = target.name
  supportCase.assignedBy = opts.actorName
  supportCase.assignedAt = new Date()
  if (['new', 'reopened', 'escalated', 'waiting_for_internal_action'].includes(previousStatus)) {
    supportCase.status = 'assigned'
  }
  supportCase.escalationHistory.push({
    at: new Date(),
    by: opts.actorName,
    reason: opts.reason ?? (previousAssignee ? `Reassigned from ${previousAssignee}` : 'Assigned to eligible employee'),
    from: previousStatus,
    to: supportCase.status,
  } as any)
  await supportCase.save()
  await appendCaseEvent(
    String(supportCase._id),
    previousAssignee ? 'reassigned' : 'assigned',
    { type: opts.actorType ?? 'agent', id: opts.actorId ?? null, name: opts.actorName },
    `Assigned to ${target.name}${opts.reason ? ` — ${opts.reason}` : ''}`,
  )
  await audit({
    actorType: opts.actorType ?? 'agent',
    actorId: opts.actorId ?? null,
    actorName: opts.actorName,
    action: 'support_case.assigned',
    entityType: 'support_case',
    entityId: String(supportCase._id),
    summary: `${supportCase.caseNumber} assigned to ${target.name}`,
  })
  await notifyUser(target.id, {
    type: 'support_case_assigned',
    priority: supportCase.priority === 'critical' || supportCase.priority === 'high' ? 'important' : 'normal',
    title: `New case ${supportCase.caseNumber}: ${supportCase.title}`,
    body: supportCase.description.slice(0, 300),
    link: `/employee/cases/${supportCase._id}`,
    entity: { type: 'support_case', id: String(supportCase._id) },
    dedupeKey: `case-assigned:${supportCase._id}:${supportCase.escalationHistory.length}`,
  })
  await emitEvent({
    type: 'support_case.assigned',
    entityType: 'support_case',
    entityId: String(supportCase._id),
    payload: { caseId: String(supportCase._id), assignedTo: target.id },
    idempotencyKey: `support_case.assigned:${supportCase._id}:${supportCase.escalationHistory.length}`,
  })
  return { assigned: true, assignedTo: target.id, reason: 'assigned' }
}

export async function listSupportCases(ctx: AuthContext, filter: { status?: string; category?: string } = {}) {
  const query: Record<string, unknown> = {}
  if (!isCeoLike(ctx)) query.assignedTo = ctx.userId
  if (filter.status) query.status = filter.status
  if (filter.category) query.category = filter.category
  const cases = await SupportCase.find(query).sort({ createdAt: -1 }).limit(200).lean()
  const customerIds = (cases as any[]).map((c) => c.customerId).filter(Boolean)
  const customers = await Customer.find({ _id: { $in: customerIds } }).lean()
  const names = new Map((customers as any[]).map((c) => [String(c._id), c.name]))
  return (cases as any[]).map((c) => ({
    ...c,
    id: String(c._id),
    customerName: c.customerId ? names.get(String(c.customerId)) ?? null : null,
  }))
}

export async function getCaseDetails(ctx: AuthContext, caseId: string) {
  const supportCase = await SupportCase.findById(caseId).lean() as any
  if (!supportCase) throw new NotFoundError('Support case not found')
  if (!isCeoLike(ctx) && String(supportCase.assignedTo) !== ctx.userId) {
    throw new ForbiddenError('This case is not assigned to you')
  }
  const events = await SupportCaseEvent.find({ caseId }).sort({ createdAt: 1 }).lean()
  const [customer, order, payment, attempt, conversation, report, researchJob, assignee] = await Promise.all([
    supportCase.customerId ? Customer.findById(supportCase.customerId).lean() : null,
    supportCase.orderId ? Order.findById(supportCase.orderId).lean() : null,
    supportCase.paymentId ? Payment.findById(supportCase.paymentId).lean() : null,
    supportCase.paymentAttemptId ? PaymentAttempt.findById(supportCase.paymentAttemptId).lean() : null,
    supportCase.conversationId ? Conversation.findById(supportCase.conversationId).lean() : null,
    supportCase.reportId ? Report.findById(supportCase.reportId).select('-artifact.bytes').lean() : null,
    supportCase.orderId ? ResearchJob.findOne({ orderId: supportCase.orderId }).select('-result').lean() : null,
    supportCase.assignedTo ? User.findById(supportCase.assignedTo).select('name role email').lean() : null,
  ])
  return {
    ...supportCase,
    id: String(supportCase._id),
    events,
    linked: {
      customer: customer && ctx.kind === 'ceo' || (customer && supportCase.customerId) ? customer : null,
      order,
      payment,
      paymentAttempt: attempt,
      conversation: conversation ? { id: String((conversation as any)._id), subject: (conversation as any).subject, status: (conversation as any).status, participantEmail: (conversation as any).participantEmail } : null,
      report,
      researchJob,
      assignee,
    },
    isCeoView: ctx.kind === 'ceo',
  }
}

async function loadCaseForWork(ctx: AuthContext, caseId: string) {
  const supportCase = await SupportCase.findById(caseId)
  if (!supportCase) throw new NotFoundError('Support case not found')
  if (!isCeoLike(ctx)) {
    if (!can(ctx.permissions, 'support.update_assigned')) throw new ForbiddenError('You do not have permission to work support cases')
    if (String(supportCase.assignedTo) !== ctx.userId) throw new ForbiddenError('This case is not assigned to you')
  }
  if (['resolved', 'closed'].includes(supportCase.status)) {
    throw new ConflictError('This case is resolved or closed. Reopen it to continue work.')
  }
  return supportCase
}

async function touchProgress(supportCase: any, ctx: AuthContext, type: string, text: string, workType?: string) {
  supportCase.lastProgressAt = new Date()
  await supportCase.save()
  await appendCaseEvent(String(supportCase._id), type, { type: 'user', id: ctx.userId, name: ctx.user.name }, text)
  if (ctx.kind === 'employee' && workType) {
    await recordWork(ctx.userId, workType, text.slice(0, 300), 'support_case', String(supportCase._id))
  }
}

export async function addCaseNote(ctx: AuthContext, caseId: string, text: string) {
  if (!text?.trim()) throw new ValidationError('Note text is required')
  const supportCase = await loadCaseForWork(ctx, caseId)
  await touchProgress(supportCase, ctx, 'note', text.trim().slice(0, 4000), 'case_note')
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'support_case.note', entityType: 'support_case', entityId: caseId, summary: `Note added to ${supportCase.caseNumber}` })
  return supportCase.toObject()
}

export async function setCaseStatus(ctx: AuthContext, caseId: string, status: 'in_progress' | 'waiting_for_customer' | 'waiting_for_internal_action', note?: string) {
  const allowed = ['in_progress', 'waiting_for_customer', 'waiting_for_internal_action']
  if (!allowed.includes(status)) throw new ValidationError('Invalid status')
  const supportCase = await loadCaseForWork(ctx, caseId)
  const from = supportCase.status
  supportCase.status = status
  if (['assigned', 'new'].includes(from)) supportCase.escalationHistory.push({ at: new Date(), by: ctx.user.name, reason: note ?? 'Started work', from, to: status } as any)
  await touchProgress(supportCase, ctx, 'status_changed', `${from} → ${status}${note ? `: ${note}` : ''}`, 'case_status')
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'support_case.status', entityType: 'support_case', entityId: caseId, summary: `${supportCase.caseNumber}: ${from} → ${status}` })
  return supportCase.toObject()
}

export async function resolveCase(
  ctx: AuthContext,
  caseId: string,
  input: { resolutionSummary: string; customerOutcome?: string },
) {
  if (!input.resolutionSummary?.trim()) throw new ValidationError('A resolution summary is required to resolve a case')
  const supportCase = await loadCaseForWork(ctx, caseId)
  supportCase.status = 'resolved'
  supportCase.resolutionSummary = input.resolutionSummary.trim().slice(0, 4000)
  supportCase.customerOutcome = (input.customerOutcome ?? '').trim().slice(0, 2000)
  supportCase.resolvedAt = new Date()
  supportCase.resolvedBy = ctx.userId as any
  supportCase.lastProgressAt = new Date()
  await supportCase.save()
  await appendCaseEvent(String(supportCase._id), 'resolved', { type: 'user', id: ctx.userId, name: ctx.user.name }, supportCase.resolutionSummary)
  if (ctx.kind === 'employee') {
    await recordWork(ctx.userId, 'case_resolved', `Resolved ${supportCase.caseNumber}: ${supportCase.resolutionSummary.slice(0, 200)}`, 'support_case', String(supportCase._id))
  }
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'support_case.resolved', entityType: 'support_case', entityId: caseId, summary: `Resolved ${supportCase.caseNumber}` })
  await emitEvent({
    type: 'support_case.resolved',
    entityType: 'support_case',
    entityId: String(supportCase._id),
    payload: { caseId: String(supportCase._id), resolvedBy: ctx.userId },
    idempotencyKey: `support_case.resolved:${supportCase._id}:${supportCase.resolvedAt?.getTime()}`,
  })
  return supportCase.toObject()
}

export async function reopenCase(ctx: AuthContext, caseId: string, reason: string) {
  if (!reason?.trim()) throw new ValidationError('A reason is required to reopen a case')
  const supportCase = await SupportCase.findById(caseId)
  if (!supportCase) throw new NotFoundError('Support case not found')
  if (!isCeoLike(ctx) && String(supportCase.assignedTo) !== ctx.userId) throw new ForbiddenError('This case is not assigned to you')
  if (!['resolved', 'closed'].includes(supportCase.status)) throw new ConflictError('Only resolved or closed cases can be reopened')
  const from = supportCase.status
  supportCase.status = 'reopened'
  supportCase.reopenReason = reason.trim().slice(0, 2000)
  supportCase.reopenedCount = (supportCase.reopenedCount ?? 0) + 1
  supportCase.resolvedAt = null
  supportCase.lastProgressAt = new Date()
  supportCase.escalationHistory.push({ at: new Date(), by: ctx.user.name, reason: reason.trim(), from, to: 'reopened' } as any)
  await supportCase.save()
  await appendCaseEvent(String(supportCase._id), 'reopened', { type: 'user', id: ctx.userId, name: ctx.user.name }, reason.trim())
  if (ctx.kind === 'employee') await recordWork(ctx.userId, 'case_reopened', `Reopened ${supportCase.caseNumber}`, 'support_case', String(supportCase._id))
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'support_case.reopened', entityType: 'support_case', entityId: caseId, summary: `Reopened ${supportCase.caseNumber}: ${reason.slice(0, 120)}` })
  return supportCase.toObject()
}

export async function closeCase(ctx: AuthContext, caseId: string) {
  if (!isCeoLike(ctx)) throw new ForbiddenError('Only the CEO can close support cases')
  const supportCase = await SupportCase.findById(caseId)
  if (!supportCase) throw new NotFoundError('Support case not found')
  if (supportCase.status !== 'resolved') throw new ConflictError('Resolve the case before closing it')
  supportCase.status = 'closed'
  supportCase.lastProgressAt = new Date()
  await supportCase.save()
  await appendCaseEvent(String(supportCase._id), 'closed', { type: 'user', id: ctx.userId, name: ctx.user.name }, 'Closed by CEO')
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'support_case.closed', entityType: 'support_case', entityId: caseId, summary: `Closed ${supportCase.caseNumber}` })
  return supportCase.toObject()
}

export async function employeeEscalateCase(ctx: AuthContext, caseId: string, reason: string) {
  if (!reason?.trim()) throw new ValidationError('A reason is required to escalate')
  const supportCase = await loadCaseForWork(ctx, caseId)
  if (ctx.kind === 'employee') await recordWork(ctx.userId, 'case_escalated', `Escalated ${supportCase.caseNumber}: ${reason.slice(0, 200)}`, 'support_case', caseId)
  return escalateCaseToCeo(caseId, { reason: reason.trim(), by: ctx.user.name, actor: { type: 'user', id: ctx.userId, name: ctx.user.name } })
}

export async function replyCustomerOnCase(ctx: AuthContext, caseId: string, body: string, subject?: string) {
  if (!body?.trim()) throw new ValidationError('Reply text is required')
  const supportCase = await loadCaseForWork(ctx, caseId)
  if (!supportCase.customerId) throw new ConflictError('This case has no linked customer to reply to')
  const customer = await Customer.findById(supportCase.customerId).lean() as any
  if (!customer?.email) throw new ConflictError('Customer has no email address')
  let conversation: any = supportCase.conversationId ? await Conversation.findById(supportCase.conversationId) : null
  if (!conversation) {
    conversation = await Conversation.findOne({ customerId: customer._id }).sort({ createdAt: -1 })
  }
  if (!conversation) {
    conversation = await Conversation.create({
      customerId: customer._id,
      subject: supportCase.title,
      participantEmail: customer.email,
      participantName: customer.name,
      status: 'waiting_us',
    })
  }
  const { sendOutboundMessage } = await import('./conversations')
  const result = await sendOutboundMessage({
    conversation,
    subject: subject ? subject : undefined,
    bodyText: body.trim(),
    purpose: 'support_reply',
    agentKey: null,
    userId: ctx.userId,
  })
  if (result.status === 'sent') {
    await touchProgress(supportCase, ctx, 'customer_message', `Reply sent to ${customer.email}: ${body.slice(0, 200)}`, 'customer_reply')
    if (supportCase.status === 'assigned' || supportCase.status === 'new') supportCase.status = 'waiting_for_customer'
    if (supportCase.status === 'waiting_for_internal_action') supportCase.status = 'waiting_for_customer'
    supportCase.lastProgressAt = new Date()
    await supportCase.save()
    supportCase.conversationId = conversation._id as any
    await supportCase.save()
  }
  return { status: result.status, reason: result.reason ?? null, messageId: result.message ? String(result.message._id) : null }
}

// ---------------------------------------------------------------------------
// Employee scoping helpers
// ---------------------------------------------------------------------------

export async function employeeAssignedCaseIds(employeeId: string): Promise<string[]> {
  const cases = await SupportCase.find({ assignedTo: employeeId }).select('_id').lean()
  return (cases as any[]).map((c) => String(c._id))
}

export async function employeeCanAccessCustomer(employeeId: string, customerId: string): Promise<boolean> {
  const hit = await SupportCase.exists({ assignedTo: employeeId, customerId })
  return !!hit
}

// ---------------------------------------------------------------------------
// Monitoring jobs
// ---------------------------------------------------------------------------

export async function monitorSupportCases(): Promise<{ checked: number; alerts: number; transfers: number; skipped?: boolean }> {
  const enabled = await getSetting('supportEscalationEnabled')
  if (!enabled) return { checked: 0, alerts: 0, transfers: 0, skipped: true }
  const alertHours = Math.max(1, await getSetting('supportCaseAlertHours'))
  const transferHours = Math.max(alertHours, await getSetting('supportCaseTransferHours'))
  const cases = await SupportCase.find({
    status: { $in: ['new', 'assigned', 'in_progress', 'waiting_for_customer', 'waiting_for_internal_action'] },
  }).limit(200)
  let alerts = 0
  let transfers = 0
  const now = Date.now()
  for (const supportCase of cases) {
    const lastProgress = new Date(supportCase.lastProgressAt ?? supportCase.createdAt).getTime()
    const hours = (now - lastProgress) / 3_600_000
    if (hours >= transferHours) {
      await escalateCaseToCeo(String(supportCase._id), {
        reason: `No recorded progress for ${Math.floor(hours)} hours (transfer threshold ${transferHours}h). Unresolved beyond company policy; transferred to the CEO.`,
        by: 'central_manager',
        actor: { type: 'agent', name: 'Central AI Manager' },
      })
      transfers += 1
      continue
    }
    if (hours >= alertHours) {
      const lastAlert = supportCase.lastStaleAlertAt ? new Date(supportCase.lastStaleAlertAt).getTime() : 0
      if (now - lastAlert > alertHours * 3_600_000) {
        supportCase.lastStaleAlertAt = new Date()
        await supportCase.save()
        await notifyCeo({
          type: 'support_case_stale',
          priority: 'important',
          title: `${supportCase.caseNumber} has no recorded progress for ${Math.floor(hours)}h`,
          body: `${supportCase.title} — assigned to ${supportCase.assignedToName ?? 'nobody'} (status: ${supportCase.status}). It will be transferred to you after ${transferHours}h without progress.`,
          link: `/ceo/support/${supportCase._id}`,
          entity: { type: 'support_case', id: String(supportCase._id) },
          dedupeKey: `case-stale:${supportCase._id}:${lastProgress}`,
        })
        alerts += 1
      }
    }
  }
  return { checked: cases.length, alerts, transfers }
}

export async function flagMissedDeliveryTargets(): Promise<{ flagged: number }> {
  const now = new Date()
  const orders = await Order.find({ status: { $in: ACTIVE_ORDER_STATUSES }, dueAt: { $ne: null, $lt: now } }).limit(100).lean()
  let flagged = 0
  for (const order of orders as any[]) {
    const dedupeKey = `missed-target:${order._id}`
    const existing = await SupportCase.exists({ dedupeKey })
    if (existing) continue
    const hoursLate = Math.floor((now.getTime() - new Date(order.dueAt).getTime()) / 3_600_000)
    await Order.updateOne(
      { _id: order._id, delayReason: null },
      { $set: { delayReason: `Delivery target passed ${hoursLate}h ago; status ${order.status}` } },
    )
    await createSupportCase({
      category: 'missed_delivery_target',
      priority: 'high',
      title: `Order ${order.orderNumber} missed its delivery target`,
      description: `Order ${order.orderNumber} is still "${order.status}" ${hoursLate} hours after its delivery target. The customer has not received a completed delivery yet. Investigate the current step, unblock it and keep the customer informed.`,
      customerId: String(order.customerId),
      orderId: String(order._id),
      source: 'delivery_monitor',
      dedupeKey,
      autoAssign: true,
    })
    await notifyCeo({
      type: 'missed_delivery_target',
      priority: 'important',
      title: `Missed delivery target: ${order.orderNumber}`,
      body: `Still ${order.status} ${hoursLate}h past target. A support case has been opened.`,
      link: `/ceo/orders/${order._id}`,
      entity: { type: 'order', id: String(order._id) },
      dedupeKey,
    })
    flagged += 1
  }
  return { flagged }
}

export async function listCaseEvents(caseId: string) {
  return SupportCaseEvent.find({ caseId }).sort({ createdAt: 1 }).lean()
}

export { Delivery }
