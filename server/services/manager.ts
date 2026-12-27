import { z } from 'zod'
import {
  AgentRun,
  ApprovalRequest,
  BackupRecord,
  Delivery,
  Order,
  Payment,
  PaymentAttempt,
  Prospect,
  Report,
  ResearchJob,
  SupportCase,
  SystemSetting,
  User,
} from '../models'
import { getMode } from '../config/env'
import { runAgent, listAgentsWithHealth } from './agents'
import { audit } from './audit'
import { createOrderFromDeal } from './sales'
import { enqueue, getQueueStats } from './jobs'
import { notifyCeo } from './notifications'
import { getActivePolicyText, getBusinessKnowledge } from './knowledge'
import { getSetting } from './settings'
import { assignSupportCase, countOpenCasesFor, createSupportCase } from './support'
import { OPEN_SUPPORT_STATUSES } from '../core/states'

export const ManagerBriefSchema = z.object({
  summary: z.string().default(''),
  priorities: z
    .array(z.object({ title: z.string().default(''), detail: z.string().default(''), owner: z.string().default('') }))
    .default([]),
  risks: z
    .array(
      z.object({
        title: z.string().default(''),
        detail: z.string().default(''),
        severity: z.enum(['low', 'medium', 'high', 'critical']).default('low'),
      }),
    )
    .default([]),
  recommendations: z.array(z.string()).default([]),
  requiresCeoAttention: z.boolean().default(false),
})

export async function buildManagerSnapshot() {
  const [agents, queueStats, orderAgg, caseAgg, openCases, approvals, deadJobs, paymentsAgg, pendingAttempts, prospectsAgg, employees, settings, worker, latestBackup, orders] =
    await Promise.all([
      listAgentsWithHealth(),
      getQueueStats(),
      Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      SupportCase.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      SupportCase.find({ status: { $in: OPEN_SUPPORT_STATUSES } }).sort({ createdAt: 1 }).limit(25).lean(),
      ApprovalRequest.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(20).lean(),
      (await import('../models')).JobRecord.find({ status: 'dead' }).sort({ finishedAt: -1 }).limit(10).lean(),
      Payment.aggregate([{ $group: { _id: '$currency', totalMinor: { $sum: '$amountMinor' }, count: { $sum: 1 } } }]),
      PaymentAttempt.find({ status: { $in: ['initialized', 'pending', 'mismatch'] } }).sort({ initializedAt: -1 }).limit(20).lean(),
      Prospect.aggregate([{ $group: { _id: '$qualificationStatus', count: { $sum: 1 } } }]),
      User.find({ role: { $ne: 'ceo' }, status: 'active' }).select('name email role permissions').lean(),
      getSetting('aiOperationsPaused'),
      SystemSetting.findOne({ key: 'workerHeartbeat' }).lean(),
      BackupRecord.findOne({ type: 'backup', status: 'succeeded' }).sort({ finishedAt: -1 }).lean(),
      Order.find({ status: { $in: ['paid', 'in_preparation', 'research_completed', 'report_ready', 'needs_review'] } })
        .sort({ updatedAt: -1 })
        .limit(15)
        .lean(),
    ])

  const employeeLoads = await Promise.all(
    (employees as any[]).map(async (e) => ({
      id: String(e._id),
      name: e.name,
      role: e.role,
      eligible: (e.permissions ?? []).includes('support.handle'),
      openCases: await countOpenCasesFor(String(e._id)),
    })),
  )

  const countMap = (rows: any[]) => Object.fromEntries(rows.map((r) => [r._id, r.count]))
  return {
    mode: getMode(),
    aiOperationsPaused: !!settings,
    workerHeartbeat: (worker as any)?.value?.at ?? null,
    agents: (agents as any[]).map((a) => ({ key: a.key, name: a.name, status: a.status, ready: a.health?.ready, reasons: a.health?.reasons ?? [] })),
    queue: queueStats,
    deadJobs: (deadJobs as any[]).map((j) => ({ type: j.type, error: j.lastError, attempts: j.attempts })),
    ordersByStatus: countMap(orderAgg),
    openOrders: (orders as any[]).map((o) => ({
      orderNumber: o.orderNumber,
      status: o.status,
      amountMinor: o.packageSnapshot?.amountMinor,
      currency: o.packageSnapshot?.currency,
      dueAt: o.dueAt,
      delayReason: o.delayReason,
    })),
    casesByStatus: countMap(caseAgg),
    openCases: (openCases as any[]).map((c) => ({
      caseNumber: c.caseNumber,
      title: c.title,
      category: c.category,
      priority: c.priority,
      status: c.status,
      assignedTo: c.assignedToName,
      assigned: !!c.assignedTo,
      hoursSinceProgress: Math.floor((Date.now() - new Date(c.lastProgressAt ?? c.createdAt).getTime()) / 3_600_000),
      reopenedCount: c.reopenedCount ?? 0,
    })),
    pendingApprovals: (approvals as any[]).map((a) => ({ id: String(a._id), type: a.type, title: a.title, reason: a.reason })),
    paymentsByCurrency: (paymentsAgg as any[]).map((p) => ({ currency: p._id, totalMinor: p.totalMinor, count: p.count })),
    openPaymentAttempts: (pendingAttempts as any[]).map((a) => ({ reference: a.reference, status: a.status, amountMinor: a.amountMinor, currency: a.currency, mode: a.mode })),
    prospects: countMap(prospectsAgg),
    employees: employeeLoads,
    latestBackupAt: (latestBackup as any)?.finishedAt ?? null,
  }
}

export function formatManagerSnapshot(snap: Awaited<ReturnType<typeof buildManagerSnapshot>>): string {
  const lines: string[] = []
  lines.push(`Mode: ${snap.mode}. AI operations paused: ${snap.aiOperationsPaused ? 'YES' : 'no'}. Worker heartbeat: ${snap.workerHeartbeat ? new Date(snap.workerHeartbeat).toISOString() : 'never'}.`)
  lines.push(`Agents: ${snap.agents.map((a: any) => `${a.key}=${a.status}${a.ready ? '' : ` (not ready: ${a.reasons.join('; ')})`}`).join(' | ')}`)
  lines.push(`Queue: ${JSON.stringify(snap.queue)}. Dead jobs: ${snap.deadJobs.length}${snap.deadJobs.slice(0, 5).map((j: any) => ` [${j.type}: ${j.error}]`).join('')}`)
  lines.push(`Orders by status: ${JSON.stringify(snap.ordersByStatus)}`)
  if (snap.openOrders.length) {
    lines.push(
      'Active orders: ' +
        snap.openOrders
          .map((o: any) => `${o.orderNumber}=${o.status}${o.dueAt && new Date(o.dueAt) < new Date() ? ' (PAST DUE)' : ''}${o.delayReason ? ` delay:${o.delayReason}` : ''}`)
          .join(' | '),
    )
  }
  lines.push(`Support cases by status: ${JSON.stringify(snap.casesByStatus)}`)
  if (snap.openCases.length) {
    lines.push(
      'Open cases: ' +
        snap.openCases
          .map((c: any) => `${c.caseNumber} [${c.priority}/${c.category}] ${c.status} assigned:${c.assignedTo ?? 'NOBODY'} progress:${c.hoursSinceProgress}h ago reopened:${c.reopenedCount}`)
          .join(' | '),
    )
  }
  lines.push(`Employees: ${snap.employees.map((e: any) => `${e.name} (${e.role}, eligible=${e.eligible}, open=${e.openCases})`).join(' | ') || 'none'}`)
  lines.push(`Pending approvals: ${snap.pendingApprovals.map((a: any) => `${a.id}:${a.type}:${a.title}`).join(' | ') || 'none'}`)
  lines.push(`Payments verified: ${JSON.stringify(snap.paymentsByCurrency)}. Open attempts: ${snap.openPaymentAttempts.map((a: any) => `${a.reference}=${a.status}`).join(' | ') || 'none'}`)
  lines.push(`Prospects by status: ${JSON.stringify(snap.prospects)}`)
  return lines.join('\n').slice(0, 8000)
}

export async function runManagerBrief(opts: { trigger?: string; userId?: string | null } = {}) {
  const snapshot = await buildManagerSnapshot()
  const result = await runAgent({
    agentKey: 'central_manager',
    taskType: 'manager.brief',
    system: 'You are the Central AI Manager of Skyline AI. Produce the operational brief from the live snapshot. Return JSON only.',
    user: [
      'Live operations snapshot:',
      formatManagerSnapshot(snapshot),
      '',
      'Active policies:',
      await getActivePolicyText(),
      ...(await getBusinessKnowledge()).slice(0, 10),
      '',
      'Produce the operational brief now.',
    ].join('\n'),
    schema: ManagerBriefSchema,
    trigger: opts.trigger ?? 'ceo',
    userId: opts.userId ?? null,
    inputSummary: 'Manager brief from live snapshot',
  })
  return { runId: result.runId, brief: result.data, snapshot }
}

// ---------------------------------------------------------------------------
// Workflow continuations
// ---------------------------------------------------------------------------

export async function onDealAgreed(dealId: string): Promise<void> {
  const { Deal } = await import('../models')
  const deal: any = await Deal.findById(dealId).lean()
  if (!deal) return
  if (deal.orderId) return
  if (deal.status !== 'agreed') return
  await createOrderFromDeal(dealId, 'central_manager')
}

export async function onPaymentVerified(payload: { orderId?: string; mode?: string; reference?: string }): Promise<void> {
  if (!payload.orderId) return
  const order: any = await Order.findById(payload.orderId).lean()
  if (!order) return
  if (payload.mode !== 'live' || getMode() !== 'live') {
    return
  }
  if (order.status !== 'paid') return
  await enqueue('order.prepare', {
    idempotencyKey: `order.prepare:${order._id}`,
    payload: { orderId: String(order._id) },
  })
}

export async function runSupportTriage(actorName = 'Central AI Manager'): Promise<{ assigned: number; escalated: number; checked: number }> {
  const unassigned = await SupportCase.find({ assignedTo: null, status: { $in: ['new', 'reopened'] } }).sort({ createdAt: 1 }).limit(50)
  let assigned = 0
  let escalated = 0
  for (const c of unassigned) {
    try {
      const result = await assignSupportCase(String(c._id), { actorType: 'agent', actorName, reason: 'Assigned by Central AI Manager triage' })
      if (result.assigned) assigned += 1
      else if (result.escalated) escalated += 1
    } catch (err) {
      console.error('[v0] triage assignment failed', (err as Error).message)
    }
  }
  return { assigned, escalated, checked: unassigned.length }
}

/** Runs when a job exhausts its retries or fails permanently: make failure visible and recoverable. */
export async function handleDeadJob(job: any, err: Error): Promise<void> {
  const type = String(job?.type ?? 'unknown')
  const payload = job?.payload ?? {}
  await notifyCeo({
    type: 'job_dead',
    priority: 'critical',
    title: `Background job failed permanently: ${type}`,
    body: `${err.message}`.slice(0, 400),
    link: '/ceo/system',
    entity: { type: 'job', id: String(job?._id ?? '') },
    dedupeKey: `job-dead:${job?._id}`,
  })
  await audit({
    actorType: 'system',
    actorName: 'worker',
    action: 'job.dead',
    entityType: 'job',
    entityId: String(job?._id ?? ''),
    summary: `${type} failed permanently after ${job?.attempts ?? 0} attempt(s): ${err.message}`.slice(0, 400),
    metadata: { type, error: err.message, payload },
  })

  let orderId: string | null = payload.orderId ?? null
  if (type === 'research.poll' && payload.researchJobId) {
    const rj: any = await ResearchJob.findById(payload.researchJobId).lean()
    orderId = rj?.orderId ? String(rj.orderId) : null
  }
  if (type === 'report.poll' && payload.reportId) {
    const rp: any = await Report.findById(payload.reportId).lean()
    orderId = rp?.orderId ? String(rp.orderId) : null
  }

  if (type === 'payment.verify' && payload.reference) {
    await createSupportCase({
      category: 'payment_verification_issue',
      priority: 'high',
      title: `Could not verify payment reference ${payload.reference}`,
      description: `The payment verification job failed permanently.\nReference: ${payload.reference}\nWebhook event: ${payload.dedupeKey}\nError: ${err.message}\n\nVerify the transaction in the Paystack dashboard and reconcile the attempt manually. Do not mark the order paid without provider verification.`,
      source: 'payment_worker',
      autoAssign: true,
      dedupeKey: `job-dead:${job?._id}`,
    })
    return
  }
  if (!orderId) return
  const order: any = await Order.findById(orderId)
  if (!order) return

  if (type === 'delivery.send') {
    if (order.status === 'delivered' && !payload.resend) return
    const delivery = await Delivery.findOne({ orderId: order._id, type: 'report' }).sort({ createdAt: -1 })
    if (delivery && delivery.status !== 'sent') {
      delivery.status = 'failed'
      delivery.error = err.message.slice(0, 500)
      await delivery.save()
    }
    await Order.updateOne(
      { _id: order._id, status: { $in: ['report_ready', 'needs_review'] } },
      {
        $set: { status: 'needs_review', reviewReason: 'Report delivery failed after retries', delayReason: 'Report delivery failed after retries' },
        $push: { timeline: { status: 'needs_review', at: new Date(), note: 'Report delivery failed after retries' } },
      },
    )
    await createSupportCase({
      category: 'delivery_failure',
      priority: 'high',
      title: `Report delivery failed for order ${order.orderNumber}`,
      description: `The report passed quality checks but delivery failed after ${job?.attempts ?? 0} attempt(s).\nError: ${err.message}\n\nThe customer has not received the report. Investigate the mailbox, then ask the CEO to resend from the order page.`,
      customerId: String(order.customerId),
      orderId: String(order._id),
      reportId: order.reportId ? String(order.reportId) : null,
      source: 'delivery_worker',
      autoAssign: true,
      dedupeKey: `job-dead:${job?._id}`,
    })
    return
  }

  if (type === 'order.prepare' || type === 'research.poll') {
    const rj: any = await ResearchJob.findOne({ orderId: order._id }).lean()
    if (rj?.status === 'completed') return
    await Order.updateOne(
      { _id: order._id, status: { $in: ['in_preparation', 'needs_review'] } },
      {
        $set: { status: 'needs_review', reviewReason: 'Research failed after retries', delayReason: 'Research failed after retries' },
        $push: { timeline: { status: 'needs_review', at: new Date(), note: 'Research failed after retries' } },
      },
    )
    await createSupportCase({
      category: 'research_failure',
      priority: 'high',
      title: `Research failed for order ${order.orderNumber}`,
      description: `Order preparation for ${order.orderNumber} failed after ${job?.attempts ?? 0} attempt(s).\nError: ${err.message}\n\nNo report was generated and nothing was delivered. Fix the cause, then ask the CEO to retry preparation from the order page.`,
      customerId: String(order.customerId),
      orderId: String(order._id),
      source: 'order_worker',
      autoAssign: true,
      dedupeKey: `job-dead:${job?._id}`,
    })
    return
  }

  if (type === 'report.generate' || type === 'report.poll') {
    const rp: any = await Report.findOne({ orderId: order._id, type: 'order' }).sort({ createdAt: -1 })
    if (rp && rp.status === 'quality_passed') return
    if (rp) {
      rp.status = 'quality_failed'
      rp.error = err.message.slice(0, 1000)
      await rp.save()
    }
    await Order.updateOne(
      { _id: order._id, status: { $in: ['research_completed', 'needs_review'] } },
      {
        $set: { status: 'needs_review', reviewReason: 'Report generation failed after retries', delayReason: 'Report generation failed after retries' },
        $push: { timeline: { status: 'needs_review', at: new Date(), note: 'Report generation failed after retries' } },
      },
    )
    await createSupportCase({
      category: 'report_issue',
      priority: 'high',
      title: `Report generation failed for order ${order.orderNumber}`,
      description: `Report generation for ${order.orderNumber} failed after ${job?.attempts ?? 0} attempt(s).\nError: ${err.message}\n\nNo report was delivered. Fix the cause, then ask the CEO to retry preparation from the order page.`,
      customerId: String(order.customerId),
      orderId: String(order._id),
      source: 'order_worker',
      autoAssign: true,
      dedupeKey: `job-dead:${job?._id}`,
    })
  }
}

export async function agentRunStats(days = 7) {
  const start = new Date(Date.now() - days * 24 * 3600_000)
  return AgentRun.aggregate([
    { $match: { createdAt: { $gte: start } } },
    {
      $group: {
        _id: '$agentKey',
        runs: { $sum: 1 },
        succeeded: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        avgDurationMs: { $avg: '$durationMs' },
      },
    },
  ])
}
