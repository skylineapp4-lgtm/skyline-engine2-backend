import { Hono } from 'hono'
import { z } from 'zod'
import { AuditLog, JobRecord, User } from '../models'
import { OPEN_SUPPORT_STATUSES } from '../core/states'
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors'
import { getMode } from '../config/env'
import { ok, param, parseBody, requireCeo, requirePermission, type AppEnv } from '../http'
import { audit } from '../services/audit'
import { can } from '../core/permissions'
import { listNotifications, markAllNotificationsRead, markNotificationRead, unreadNotificationCount } from '../services/notifications'
import { createDirectThread, createGroupThread, getThreadForUser, listThreadsForUser, markThreadRead, sendThreadMessage } from '../services/messages'
import {
  addCaseNote,
  assignSupportCase,
  closeCase,
  countOpenCasesFor,
  createSupportCase,
  employeeEscalateCase,
  findEligibleEmployees,
  getCaseDetails,
  listSupportCases,
  reopenCase,
  replyCustomerOnCase,
  resolveCase,
  setCaseStatus,
} from '../services/support'
import { getAnalytics, getCeoDashboard, getEmployeeDashboard } from '../services/dashboard'
import {
  completeLiveActivation,
  evaluateLiveReadiness,
  getHealthOverview,
  runEmailSelfTest,
  runImapVerification,
  runIntegrationChecks,
} from '../services/health'
import { EDITABLE_SETTING_KEYS, getAllSettings, setSetting } from '../services/settings'
import { listBackups, runBackup, runRestoreTest } from '../services/backups'
import { enqueue, retryJobById } from '../services/jobs'
import { envInventory } from '../config/env'
import { Prospect } from '../models'

export const systemRoutes = new Hono<AppEnv>()

// ------------------------------ Notifications ------------------------------

systemRoutes.get('/notifications', async (c) => {
  const auth = c.get('auth')
  const [notifications, unread] = await Promise.all([listNotifications(auth.userId, 60), unreadNotificationCount(auth.userId)])
  return ok(c, { notifications: (notifications as any[]).map((n) => ({ ...n, id: String(n._id) })), unread })
})

systemRoutes.post('/notifications/:id/read', async (c) => {
  await markNotificationRead(c.get('auth').userId, param(c, 'id'))
  return ok(c, { read: true })
})

systemRoutes.post('/notifications/read-all', async (c) => {
  await markAllNotificationsRead(c.get('auth').userId)
  return ok(c, { read: true })
})

// --------------------------------- Messages --------------------------------

systemRoutes.get('/messages/threads', requirePermission('messages.read_own'), async (c) => ok(c, { threads: await listThreadsForUser(c.get('auth')) }))

systemRoutes.post('/messages/threads', requirePermission('messages.send_ceo'), async (c) => {
  const body = await parseBody(c, z.object({ otherUserId: z.string().min(1) }))
  return ok(c, await createDirectThread(c.get('auth'), body.otherUserId), 201)
})

systemRoutes.post('/messages/threads/group', requireCeo, requirePermission('messages.send_ceo'), async (c) => {
  const body = await parseBody(c, z.object({ title: z.string().min(2), participantIds: z.array(z.string().min(1)).min(1) }))
  return ok(c, await createGroupThread(c.get('auth'), body), 201)
})

systemRoutes.get('/messages/threads/:id', requirePermission('messages.read_own'), async (c) => ok(c, await getThreadForUser(c.get('auth'), param(c, 'id'))))

systemRoutes.post('/messages/threads/:id/messages', requirePermission('messages.read_own'), async (c) => {
  const body = await parseBody(c, z.object({ body: z.string().min(1).max(4000) }))
  return ok(c, { message: await sendThreadMessage(c.get('auth'), param(c, 'id'), body.body) }, 201)
})

systemRoutes.post('/messages/threads/:id/read', requirePermission('messages.read_own'), async (c) => {
  await markThreadRead(c.get('auth'), param(c, 'id'))
  return ok(c, { read: true })
})

systemRoutes.get('/messages/people', requirePermission('messages.read_own'), async (c) => {
  const auth = c.get('auth')
  const users = await User.find({ status: 'active' }).select('name role email').lean()
  return ok(c, {
    people: (users as any[])
      .filter((u) => auth.kind === 'ceo' || u.role !== 'ceo')
      .filter((u) => String(u._id) !== auth.userId)
      .map((u) => ({ id: String(u._id), name: u.name, role: u.role, email: u.email })),
  })
})

// ------------------------------ Support cases ------------------------------

systemRoutes.get('/support-cases/assignees', requireCeo, requirePermission('support.assign'), async (c) => {
  const eligible = await findEligibleEmployees()
  const employees = await User.find({ role: { $ne: 'ceo' }, status: 'active' }).select('name role permissions').lean()
  const loads = await Promise.all((employees as any[]).map(async (e) => ({
    id: String(e._id),
    name: e.name,
    role: e.role,
    eligible: (e.permissions ?? []).includes('support.handle'),
    openCases: await countOpenCasesFor(String(e._id)),
    inEligiblePool: eligible.some((x) => x.id === String(e._id)),
  })))
  return ok(c, { employees: loads, eligible })
})

systemRoutes.get('/support-cases', requirePermission('support.read'), async (c) => {
  const cases = await listSupportCases(c.get('auth'), { status: c.req.query('status') || undefined, category: c.req.query('category') || undefined })
  return ok(c, { cases })
})

systemRoutes.post('/support-cases', requirePermission('support.create'), async (c) => {
  const auth = c.get('auth')
  const body = await parseBody(
    c,
    z.object({
      category: z.string().min(1),
      priority: z.enum(['low', 'normal', 'high', 'critical']).optional(),
      title: z.string().min(3),
      description: z.string().optional(),
      customerId: z.string().optional(),
      orderId: z.string().optional(),
      conversationId: z.string().optional(),
    }),
  )
  const supportCase = await createSupportCase({
    ...body,
    source: `user:${auth.user.name}`,
    createdBy: auth.user.name,
    autoAssign: true,
  })
  return ok(c, { case: supportCase }, 201)
})

systemRoutes.get('/support-cases/:id', requirePermission('support.read'), async (c) => ok(c, await getCaseDetails(c.get('auth'), param(c, 'id'))))

systemRoutes.post('/support-cases/:id/assign', requireCeo, requirePermission('support.assign'), async (c) => {
  const body = await parseBody(c, z.object({ employeeId: z.string().nullable().optional(), reason: z.string().optional() })).catch(() => ({} as any))
  const auth = c.get('auth')
  return ok(c, await assignSupportCase(param(c, 'id'), {
    actorType: 'user',
    actorId: auth.userId,
    actorName: auth.user.name,
    reason: body.reason ?? 'Assigned by CEO',
    preferredEmployeeId: body.employeeId ?? null,
  }))
})

systemRoutes.post('/support-cases/:id/note', requirePermission('support.update_assigned'), async (c) => {
  const body = await parseBody(c, z.object({ text: z.string().min(1) }))
  return ok(c, { case: await addCaseNote(c.get('auth'), param(c, 'id'), body.text) })
})

systemRoutes.post('/support-cases/:id/status', requirePermission('support.update_assigned'), async (c) => {
  const body = await parseBody(c, z.object({ status: z.enum(['in_progress', 'waiting_for_customer', 'waiting_for_internal_action']), note: z.string().optional() }))
  return ok(c, { case: await setCaseStatus(c.get('auth'), param(c, 'id'), body.status, body.note) })
})

systemRoutes.post('/support-cases/:id/resolve', requirePermission('support.update_assigned'), async (c) => {
  const body = await parseBody(c, z.object({ resolutionSummary: z.string().min(3), customerOutcome: z.string().optional() }))
  return ok(c, { case: await resolveCase(c.get('auth'), param(c, 'id'), body) })
})

systemRoutes.post('/support-cases/:id/reopen', requirePermission('support.update_assigned'), async (c) => {
  const body = await parseBody(c, z.object({ reason: z.string().min(3) }))
  return ok(c, { case: await reopenCase(c.get('auth'), param(c, 'id'), body.reason) })
})

systemRoutes.post('/support-cases/:id/escalate', requirePermission('support.update_assigned'), async (c) => {
  const body = await parseBody(c, z.object({ reason: z.string().min(3) }))
  return ok(c, { case: await employeeEscalateCase(c.get('auth'), param(c, 'id'), body.reason) })
})

systemRoutes.post('/support-cases/:id/reply', requirePermission('support.update_assigned'), async (c) => {
  const body = await parseBody(c, z.object({ body: z.string().min(1), subject: z.string().optional() }))
  return ok(c, await replyCustomerOnCase(c.get('auth'), param(c, 'id'), body.body, body.subject))
})

systemRoutes.post('/support-cases/:id/close', requireCeo, requirePermission('support.assign'), async (c) => ok(c, { case: await closeCase(c.get('auth'), param(c, 'id')) }))

// -------------------------------- Dashboard --------------------------------

systemRoutes.get('/dashboard', async (c) => {
  const auth = c.get('auth')
  if (auth.kind === 'ceo') return ok(c, await getCeoDashboard())
  return ok(c, await getEmployeeDashboard(auth))
})

systemRoutes.get('/analytics', requireCeo, requirePermission('analytics.read'), async (c) =>
  ok(c, await getAnalytics(Number(c.req.query('days')) || 30)),
)

systemRoutes.get('/prospects-summary', requireCeo, async (c) => {
  const rows = await Prospect.aggregate([
    { $group: { _id: { status: '$qualificationStatus', missingEmail: { $eq: ['$contactEmail', null] } }, count: { $sum: 1 } } },
  ])
  return ok(c, { rows })
})

// --------------------------------- System ----------------------------------

systemRoutes.get('/system/health', requireCeo, requirePermission('health.read'), async (c) => ok(c, await getHealthOverview()))

systemRoutes.post('/system/health/checks', requireCeo, requirePermission('integrations.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, { results: await runIntegrationChecks({ id: auth.userId, name: auth.user.name }) })
})

systemRoutes.post('/system/health/email-test', requireCeo, requirePermission('integrations.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, await runEmailSelfTest({ id: auth.userId, name: auth.user.name, email: auth.user.email }))
})

systemRoutes.post('/system/health/imap-check', requireCeo, requirePermission('integrations.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, await runImapVerification({ id: auth.userId, name: auth.user.name }))
})

systemRoutes.get('/system/live-readiness', requireCeo, requirePermission('settings.read'), async (c) => ok(c, await evaluateLiveReadiness()))

systemRoutes.post('/system/live-activation', requireCeo, requirePermission('settings.manage'), async (c) => {
  const body = await parseBody(c, z.object({ confirm: z.boolean(), testsPassed: z.boolean(), e2ePassed: z.boolean() }))
  const auth = c.get('auth')
  return ok(c, await completeLiveActivation({ id: auth.userId, name: auth.user.name }, body))
})

systemRoutes.get('/settings', requireCeo, requirePermission('settings.read'), async (c) => {
  const settings = await getAllSettings()
  return ok(c, {
    settings,
    editableKeys: EDITABLE_SETTING_KEYS,
    mode: getMode(),
    env: envInventory(),
    serverEnvKeys: { nodeEnv: process.env.NODE_ENV ?? null },
  })
})

const BOOLEAN_SETTINGS = new Set([
  'aiOperationsPaused',
  'outreachEnabled',
  'prospectingScheduleEnabled',
  'supportEscalationEnabled',
  'postDeliveryFollowUpEnabled',
  'engineContractsAcknowledged',
])
const NUMBER_SETTINGS: Record<string, { min: number; max: number; integer: boolean }> = {
  supportCaseAlertHours: { min: 1, max: 720, integer: true },
  supportCaseTransferHours: { min: 1, max: 1440, integer: true },
  maxFollowUps: { min: 0, max: 10, integer: true },
  followUpIntervalHours: { min: 1, max: 720, integer: true },
  outreachDailyLimit: { min: 1, max: 1000, integer: true },
  prospectDailyTarget: { min: 0, max: 1000, integer: true },
  supportCaseCapacityPerEmployee: { min: 1, max: 100, integer: true },
  employeeSessionTtlMinutes: { min: 5, max: 720, integer: true },
  ceoSessionTtlMinutes: { min: 15, max: 4320, integer: true },
  backupIntervalHours: { min: 1, max: 720, integer: true },
}

systemRoutes.patch('/settings', requireCeo, requirePermission('settings.manage'), async (c) => {
  const body = await parseBody(c, z.object({ updates: z.record(z.string(), z.unknown()) }))
  const auth = c.get('auth')
  const applied: string[] = []
  for (const [key, raw] of Object.entries(body.updates)) {
    if (!(EDITABLE_SETTING_KEYS as readonly string[]).includes(key)) {
      throw new ValidationError(`Setting "${key}" cannot be edited here`)
    }
    let value: unknown = raw
    if (BOOLEAN_SETTINGS.has(key)) {
      if (typeof raw !== 'boolean') throw new ValidationError(`${key} must be true or false`)
    } else if (NUMBER_SETTINGS[key]) {
      const spec = NUMBER_SETTINGS[key]
      const num = Number(raw)
      if (!Number.isFinite(num) || (spec.integer && !Number.isInteger(num)) || num < spec.min || num > spec.max) {
        throw new ValidationError(`${key} must be ${spec.integer ? 'a whole number' : 'a number'} between ${spec.min} and ${spec.max}`)
      }
      value = num
    } else if (key === 'targetMarket') {
      const tm = raw as { industries?: unknown; geographies?: unknown; profile?: unknown }
      const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 12) : [])
      value = { industries: list(tm?.industries), geographies: list(tm?.geographies), profile: typeof tm?.profile === 'string' ? tm.profile.slice(0, 600) : '' }
    } else {
      throw new ValidationError(`Setting "${key}" is not supported`)
    }
    await setSetting(key, value, auth.user.name)
    applied.push(key)
  }
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'settings.updated', summary: `Updated settings: ${applied.join(', ')}`, metadata: body.updates })
  const settings = await getAllSettings()
  return ok(c, { settings, applied })
})

systemRoutes.get('/audit', requireCeo, requirePermission('audit.read'), async (c) => {
  const action = c.req.query('action')
  const query: Record<string, unknown> = {}
  if (action) query.action = { $regex: `^${action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` }
  const limit = Math.max(1, Math.min(300, Number(c.req.query('limit')) || 120))
  const logs = await AuditLog.find(query).sort({ createdAt: -1 }).limit(limit).lean()
  return ok(c, { logs })
})

systemRoutes.get('/jobs', requireCeo, requirePermission('jobs.manage'), async (c) => {
  const query: Record<string, unknown> = {}
  if (c.req.query('status')) query.status = c.req.query('status')
  const jobs = await JobRecord.find(query).sort({ createdAt: -1 }).limit(150).lean()
  return ok(c, {
    jobs: (jobs as any[]).map((j) => ({
      id: String(j._id),
      type: j.type,
      status: j.status,
      attempts: j.attempts,
      maxAttempts: j.maxAttempts,
      lastError: j.lastError,
      runAt: j.runAt,
      createdAt: j.createdAt,
      finishedAt: j.finishedAt,
      idempotencyKey: j.idempotencyKey,
      result: j.result,
    })),
  })
})

systemRoutes.post('/jobs/:id/retry', requireCeo, requirePermission('jobs.manage'), async (c) => {
  const auth = c.get('auth')
  const job = await retryJobById(param(c, 'id'))
  if (!job) throw new NotFoundError('Job not found')
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'job.retried', entityType: 'job', entityId: String(job._id), summary: `Re-queued job ${job.type}` })
  return ok(c, { job: { id: String(job._id), status: job.status, type: job.type } })
})

systemRoutes.post('/jobs/:id/cancel', requireCeo, requirePermission('jobs.manage'), async (c) => {
  const job = await JobRecord.findById(param(c, 'id'))
  if (!job) throw new NotFoundError('Job not found')
  if (['running', 'succeeded'].includes(job.status)) throw new ConflictError('Running or finished jobs cannot be cancelled')
  job.status = 'cancelled'
  await job.save()
  return ok(c, { cancelled: true })
})

systemRoutes.post('/jobs/run-now', requireCeo, requirePermission('jobs.manage'), async (c) => {
  const body = await parseBody(c, z.object({ type: z.enum(['payment.reconcile', 'followup.sweep', 'support.monitor', 'health.periodic', 'inbox.poll']) }))
  const auth = c.get('auth')
  const job = await enqueue(body.type, { payload: {}, maxAttempts: 1 })
  await audit({ actorType: 'user', actorId: auth.userId, actorName: auth.user.name, action: 'job.manual', entityType: 'job', entityId: String(job._id), summary: `Triggered ${body.type} manually` })
  return ok(c, { jobId: String(job._id) }, 202)
})

systemRoutes.get('/backups', requireCeo, requirePermission('backups.manage'), async (c) => ok(c, { backups: await listBackups() }))

systemRoutes.post('/backups/run', requireCeo, requirePermission('backups.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, { backup: await runBackup(auth.user.name) })
})

systemRoutes.post('/backups/restore-test', requireCeo, requirePermission('backups.manage'), async (c) => {
  const auth = c.get('auth')
  return ok(c, { backup: await runRestoreTest(auth.user.name) })
})

export { OPEN_SUPPORT_STATUSES, can, ForbiddenError }
