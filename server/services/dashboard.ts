import { Types } from 'mongoose'
import {
  AgentRun,
  ApprovalRequest,
  AuditLog,
  CompensationReport,
  Conversation,
  Customer,
  Deal,
  DirectMessage,
  EmployeeWorkRecord,
  JobRecord,
  Message,
  MessageThread,
  Order,
  Payment,
  PaymentAttempt,
  Policy,
  Prospect,
  SupportCase,
  SystemSetting,
  User,
} from '../models'
import { ACTIVE_ORDER_STATUSES, OPEN_SUPPORT_STATUSES } from '../core/states'
import { getMode, missingLiveEnv } from '../config/env'
import type { AuthContext } from './auth'
import { unreadNotificationCount } from './notifications'
import { getQueueStats } from './jobs'
import { listAgentsWithHealth } from './agents'
import { getSetting } from './settings'
import { employeeAssignedCaseIds } from './support'

function countMap(rows: { _id: string; count: number }[]): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r._id, r.count]))
}

export async function getCeoDashboard() {
  const [
    orderAgg,
    caseAgg,
    prospectAgg,
    paymentsAgg,
    pendingAttempts,
    deliveredCount,
    customersCount,
    unassignedCases,
    pendingApprovals,
    deadJobs,
    queue,
    agents,
    recentOrders,
    recentCases,
    recentApprovals,
    recentAudit,
    recentPayments,
    worker,
    aiPaused,
    lowerTarget,
  ] = await Promise.all([
    Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    SupportCase.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Prospect.aggregate([{ $group: { _id: '$qualificationStatus', count: { $sum: 1 } } }]),
    Payment.aggregate([{ $group: { _id: '$currency', totalMinor: { $sum: '$amountMinor' }, count: { $sum: 1 } } }]),
    PaymentAttempt.countDocuments({ status: { $in: ['initialized', 'pending', 'mismatch'] } }),
    Order.countDocuments({ status: 'delivered' }),
    Customer.countDocuments({}),
    SupportCase.countDocuments({ assignedTo: null, status: { $in: ['new', 'reopened'] } }),
    ApprovalRequest.countDocuments({ status: 'pending' }),
    JobRecord.countDocuments({ status: 'dead' }),
    getQueueStats(),
    listAgentsWithHealth(),
    Order.find({}).sort({ updatedAt: -1 }).limit(6).lean(),
    SupportCase.find({}).sort({ updatedAt: -1 }).limit(6).lean(),
    ApprovalRequest.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(4).lean(),
    AuditLog.find({}).sort({ createdAt: -1 }).limit(10).lean(),
    Payment.find({}).sort({ verifiedAt: -1 }).limit(5).lean(),
    SystemSetting.findOne({ key: 'workerHeartbeat' }).lean(),
    getSetting('aiOperationsPaused'),
    Prospect.countDocuments({ qualificationStatus: 'qualified', contactEmail: null }),
  ])

  const orderCounts = countMap(orderAgg as any[])
  const caseCounts = countMap(caseAgg as any[])
  const prospectCounts = countMap(prospectAgg as any[])
  const activeOrders = ACTIVE_ORDER_STATUSES.reduce((sum, s) => sum + (orderCounts[s] ?? 0), 0)
  const openCases = OPEN_SUPPORT_STATUSES.reduce((sum, s) => sum + (caseCounts[s] ?? 0), 0)
  const customerNames = new Map(
    ((await Customer.find({ _id: { $in: (recentCases as any[]).map((c) => c.customerId).filter(Boolean) } }).lean()) as any[]).map((c) => [String(c._id), c.name]),
  )

  return {
    mode: getMode(),
    aiOperationsPaused: !!aiPaused,
    workerHeartbeat: (worker as any)?.value?.at ?? null,
    metrics: {
      customers: customersCount,
      activeOrders,
      pendingPaymentOrders: orderCounts.pending_payment ?? 0,
      deliveredOrders: deliveredCount,
      openCases,
      unassignedCases,
      pendingApprovals,
      deadJobs,
      queueBacklog: (queue.queued ?? 0) + (queue.failed ?? 0),
      prospectsQualified: (prospectCounts.qualified ?? 0) + (prospectCounts.ready_for_conversation ?? 0),
      prospectsNeedingContact: lowerTarget,
      prospectsContacted: (prospectCounts.contacted ?? 0) + (prospectCounts.responded ?? 0),
      paymentsByCurrency: paymentsAgg,
      openPaymentAttempts: pendingAttempts,
      agentsReady: (agents as any[]).filter((a) => a.health?.ready).length,
      agentsTotal: agents.length,
    },
    pipeline: { orders: orderCounts, cases: caseCounts, prospects: prospectCounts, deals: countMap((await Deal.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])) as any[]) },
    recentOrders: (recentOrders as any[]).map((o) => ({ id: String(o._id), orderNumber: o.orderNumber, status: o.status, amountMinor: o.packageSnapshot?.amountMinor, currency: o.packageSnapshot?.currency, updatedAt: o.updatedAt })),
    recentCases: (recentCases as any[]).map((c) => ({ id: String(c._id), caseNumber: c.caseNumber, title: c.title, status: c.status, priority: c.priority, assignedToName: c.assignedToName, customerName: c.customerId ? customerNames.get(String(c.customerId)) ?? null : null, updatedAt: c.updatedAt })),
    pendingApprovalList: (recentApprovals as any[]).map((a) => ({ id: String(a._id), type: a.type, title: a.title, reason: a.reason, createdAt: a.createdAt })),
    recentPayments: (recentPayments as any[]).map((p) => ({ id: String(p._id), reference: p.reference, amountMinor: p.amountMinor, currency: p.currency, mode: p.mode, verifiedAt: p.verifiedAt, verificationSource: p.verificationSource })),
    recentActivity: (recentAudit as any[]).map((a) => ({ id: String(a._id), action: a.action, summary: a.summary, actorName: a.actorName, createdAt: a.createdAt })),
    agents: (agents as any[]).map((a) => ({ key: a.key, name: a.name, status: a.status, ready: a.health?.ready, reasons: a.health?.reasons ?? [], lastRunAt: a.lastRunAt, lastError: a.lastError })),
    liveEnvMissing: missingLiveEnv().length,
  }
}

export async function getEmployeeDashboard(ctx: AuthContext) {
  const caseIds = await employeeAssignedCaseIds(ctx.userId)
  const [cases, countsAgg, unreadNotifications, threads, workRecords, policies, compReports, conversationsCount] = await Promise.all([
    SupportCase.find({ assignedTo: ctx.userId }).sort({ updatedAt: -1 }).limit(8).lean(),
    SupportCase.aggregate([
    { $match: { assignedTo: new Types.ObjectId(ctx.userId) } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]),
    unreadNotificationCount(ctx.userId),
    MessageThread.find({ participantIds: ctx.userId }).select('_id').lean(),
    EmployeeWorkRecord.find({ employeeId: ctx.userId }).sort({ createdAt: -1 }).limit(8).lean(),
    Policy.find({ status: 'active' }).select('key title version effectiveAt').lean(),
    CompensationReport.find({ employeeId: ctx.userId }).sort({ periodEnd: -1 }).limit(6).lean(),
    Conversation.countDocuments({ customerId: { $ne: null } }),
  ])
  const threadIds = (threads as any[]).map((t) => t._id)
  const unreadMessages = threadIds.length
    ? await DirectMessage.countDocuments({ threadId: { $in: threadIds }, senderId: { $ne: ctx.userId }, 'readBy.userId': { $ne: ctx.userId } })
    : 0
  const customerIds = (cases as any[]).map((c) => c.customerId).filter(Boolean)
  const customers = await Customer.find({ _id: { $in: customerIds } }).select('name email').lean()
  const names = new Map((customers as any[]).map((c) => [String(c._id), c]))
  return {
    myCases: (cases as any[]).map((c) => ({
      id: String(c._id),
      caseNumber: c.caseNumber,
      title: c.title,
      category: c.category,
      priority: c.priority,
      status: c.status,
      customerName: c.customerId ? names.get(String(c.customerId))?.name ?? null : null,
      lastProgressAt: c.lastProgressAt,
      updatedAt: c.updatedAt,
      reopenedCount: c.reopenedCount ?? 0,
    })),
    caseCounts: countMap(countsAgg as any[]),
    assignedCaseIds: caseIds,
    unreadNotifications,
    unreadMessages,
    recentWork: workRecords,
    policies: (policies as any[]).map((p) => ({ key: p.key, title: p.title, version: p.version, effectiveAt: p.effectiveAt })),
    compensationReports: (compReports as any[]).map((r) => ({ id: String(r._id), periodStart: r.periodStart, periodEnd: r.periodEnd, totalMinor: r.totalMinor, currency: r.currency, status: r.status })),
    conversationsCount,
    role: ctx.user.role,
    employeeCode: ctx.user.employeeCode,
  }
}

function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export async function getAnalytics(daysInput = 30) {
  const days = Math.max(1, Math.min(365, Math.floor(Number(daysInput) || 30)))
  const start = new Date(Date.now() - days * 24 * 3600_000)

  const [prospects, outreachSent, replies, deals, dealsAgreed, orders, payments, deliveries, missedTargets, agentStats, caseResolutions, caseRows] = await Promise.all([
    Prospect.find({ createdAt: { $gte: start } }).select('qualificationStatus createdAt').lean(),
    Message.countDocuments({ direction: 'outbound', purpose: 'outreach', createdAt: { $gte: start } }),
    Message.countDocuments({ direction: 'inbound', createdAt: { $gte: start } }),
    Deal.countDocuments({ createdAt: { $gte: start } }),
    Deal.countDocuments({ 'agreement.agreedAt': { $gte: start } }),
    Order.find({ createdAt: { $gte: start } }).select('status dueAt paidAt deliveredAt createdAt packageSnapshot').lean(),
    Payment.find({ verifiedAt: { $gte: start } }).select('amountMinor currency verifiedAt mode').lean(),
    Order.countDocuments({ deliveredAt: { $gte: start } }),
    Order.countDocuments({ dueAt: { $lt: new Date() }, status: { $in: ACTIVE_ORDER_STATUSES } }),
    AgentRun.aggregate([
      { $match: { createdAt: { $gte: start } } },
      {
        $group: {
          _id: '$agentKey',
          runs: { $sum: 1 },
          succeeded: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
          avgDurationMs: { $avg: '$durationMs' },
          promptTokens: { $sum: { $ifNull: ['$usage.promptTokens', 0] } },
          completionTokens: { $sum: { $ifNull: ['$usage.completionTokens', 0] } },
        },
      },
      { $sort: { runs: -1 } },
    ]),
    SupportCase.find({ resolvedAt: { $gte: start }, resolvedBy: { $ne: null } }).select('resolvedBy resolvedAt createdAt reopenedCount priority').lean(),
    SupportCase.find({ createdAt: { $gte: start } }).select('status createdAt resolvedAt').lean(),
  ])

  const currencyTotals = new Map<string, number>()
  const byDay = new Map<string, { date: string; currency: string; totalMinor: number; count: number }>()
  for (const p of payments as any[]) {
    currencyTotals.set(p.currency, (currencyTotals.get(p.currency) ?? 0) + p.amountMinor)
    const key = `${dateKey(new Date(p.verifiedAt))}|${p.currency}`
    const row = byDay.get(key) ?? { date: dateKey(new Date(p.verifiedAt)), currency: p.currency, totalMinor: 0, count: 0 }
    row.totalMinor += p.amountMinor
    row.count += 1
    byDay.set(key, row)
  }
  const dominantCurrency = Array.from(currencyTotals.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'USD'
  const series = Array.from(byDay.values())
    .filter((r) => r.currency === dominantCurrency)
    .sort((a, b) => a.date.localeCompare(b.date))

  const delivered = (orders as any[]).filter((o) => o.deliveredAt && o.paidAt)
  const cycleHours = delivered.map((o) => (new Date(o.deliveredAt).getTime() - new Date(o.paidAt).getTime()) / 3_600_000)
  const onTime = delivered.filter((o) => o.dueAt && new Date(o.deliveredAt) <= new Date(o.dueAt)).length

  const employeeMap = new Map<string, { resolved: number; reopened: number; totalHours: number }>()
  for (const c of caseResolutions as any[]) {
    const id = String(c.resolvedBy)
    const row = employeeMap.get(id) ?? { resolved: 0, reopened: 0, totalHours: 0 }
    row.resolved += 1
    if ((c.reopenedCount ?? 0) > 0) row.reopened += 1
    row.totalHours += (new Date(c.resolvedAt).getTime() - new Date(c.createdAt).getTime()) / 3_600_000
    employeeMap.set(id, row)
  }
  const employees = await User.find({ _id: { $in: Array.from(employeeMap.keys()) } }).select('name').lean()
  const employeeNames = new Map((employees as any[]).map((e) => [String(e._id), e.name]))

  return {
    days,
    funnel: {
      prospectsDiscovered: prospects.length,
      prospectsQualified: (prospects as any[]).filter((p) => !['duplicate', 'rejected'].includes(p.qualificationStatus)).length,
      outreachSent,
      repliesReceived: replies,
      dealsCreated: deals,
      dealsAgreed,
      ordersCreated: orders.length,
      paymentsVerified: payments.length,
      ordersDelivered: deliveries,
    },
    revenue: {
      currency: dominantCurrency,
      totalMinor: currencyTotals.get(dominantCurrency) ?? 0,
      byCurrency: Array.from(currencyTotals.entries()).map(([currency, totalMinor]) => ({ currency, totalMinor })),
      series,
    },
    delivery: {
      deliveredCount: delivered.length,
      avgCycleHours: cycleHours.length ? cycleHours.reduce((a, b) => a + b, 0) / cycleHours.length : null,
      onTimePercent: delivered.length ? Math.round((onTime / delivered.length) * 100) : null,
      missedTargets,
    },
    support: {
      opened: caseRows.length,
      open: (caseRows as any[]).filter((c) => OPEN_SUPPORT_STATUSES.includes(c.status)).length,
      resolved: caseResolutions.length,
    },
    agents: (agentStats as any[]).map((a) => ({
      agentKey: a._id,
      runs: a.runs,
      succeeded: a.succeeded,
      failed: a.failed,
      avgDurationMs: a.avgDurationMs,
      promptTokens: a.promptTokens,
      completionTokens: a.completionTokens,
    })),
    employees: Array.from(employeeMap.entries()).map(([id, row]) => ({
      employeeId: id,
      name: employeeNames.get(id) ?? 'Unknown',
      resolved: row.resolved,
      reopened: row.reopened,
      avgResolutionHours: row.resolved ? row.totalHours / row.resolved : null,
    })),
  }
}

/** Compact, role-safe snapshot text used by assistants and agent chat. */
export async function buildCeoSnapshotText(): Promise<string> {
  const d = await getCeoDashboard()
  const lines: string[] = [
    `Mode: ${d.mode}. AI paused: ${d.aiOperationsPaused ? 'yes' : 'no'}. Worker last seen: ${d.workerHeartbeat ? new Date(d.workerHeartbeat).toISOString() : 'never'}.`,
    `Customers: ${d.metrics.customers}. Prospects qualified: ${d.metrics.prospectsQualified} (contacted/responded: ${d.metrics.prospectsContacted}, need contact email: ${d.metrics.prospectsNeedingContact}).`,
    `Orders: total pipeline ${JSON.stringify(d.pipeline.orders)}. Active: ${d.metrics.activeOrders}. Delivered: ${d.metrics.deliveredOrders}. Pending payment: ${d.metrics.pendingPaymentOrders}.`,
    `Payments verified: ${d.metrics.paymentsByCurrency.map((p: any) => `${p.currency} ${(p.totalMinor / 100).toFixed(2)} (${p.count})`).join(', ') || 'none yet'}. Open payment attempts: ${d.metrics.openPaymentAttempts}.`,
    `Support: open ${d.metrics.openCases}, unassigned ${d.metrics.unassignedCases}, by status ${JSON.stringify(d.pipeline.cases)}.`,
    `Approvals pending: ${d.metrics.pendingApprovals}. Dead background jobs: ${d.metrics.deadJobs}. Queue backlog: ${d.metrics.queueBacklog}.`,
    `Agents ready: ${d.metrics.agentsReady}/${d.metrics.agentsTotal}: ${d.agents.map((a) => `${a.key}=${a.ready ? 'ready' : `NOT READY (${a.reasons.join('; ')})`}`).join(' | ')}`,
    '',
    'Recent orders: ' + (d.recentOrders.map((o) => `${o.orderNumber}=${o.status}`).join(' | ') || 'none'),
    'Recent cases: ' + (d.recentCases.map((c) => `${c.caseNumber}[${c.status}/${c.priority}] assigned:${c.assignedToName ?? 'nobody'}`).join(' | ') || 'none'),
    'Pending approvals: ' + (d.pendingApprovalList.map((a) => `${a.title} (${a.type})`).join(' | ') || 'none'),
    'Recent activity: ' + (d.recentActivity.slice(0, 6).map((a) => `${a.action}: ${a.summary}`).join(' | ') || 'none'),
  ]
  return lines.join('\n').slice(0, 6000)
}

export async function buildEmployeeSnapshotText(ctx: AuthContext): Promise<string> {
  const d = await getEmployeeDashboard(ctx)
  const lines: string[] = [
    `Employee: ${ctx.user.name} (${ctx.user.role}, ${ctx.user.employeeCode ?? 'no code'}).`,
    `My cases: ${JSON.stringify(d.caseCounts)}. Unread notifications: ${d.unreadNotifications}. Unread direct messages: ${d.unreadMessages}.`,
    'My recent cases: ' + (d.myCases.map((c) => `${c.caseNumber} [${c.status}/${c.priority}] ${c.title}`).join(' | ') || 'none'),
    'Recent work: ' + (d.recentWork.slice(0, 5).map((w) => `${w.type}: ${w.summary}`).join(' | ') || 'none'),
    `Compensation reports: ${d.compensationReports.map((r) => `${new Date(r.periodStart).toISOString().slice(0, 10)}–${new Date(r.periodEnd).toISOString().slice(0, 10)} ${r.status}`).join(' | ') || 'none'}`,
    'Active policies: ' + d.policies.map((p) => `${p.title} v${p.version}`).join(' | '),
  ]
  return lines.join('\n').slice(0, 4000)
}

export { ApprovalRequest, MessageThread }
