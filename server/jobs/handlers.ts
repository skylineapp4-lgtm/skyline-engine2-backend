import { Order, Prospect, SupportCase, SystemSetting } from '../models'
import { ConfigError, ConflictError, JobRetryError } from '../core/errors'
import { contactReadiness } from '../core/contacts'
import { getEnv } from '../config/env'
import { registerJobHandler, enqueue, onJobDead } from '../services/jobs'
import { setEventDispatcher, dispatchEventRecord } from '../services/events'
import { getSetting } from '../services/settings'
import { handleDeadJob, onDealAgreed, onPaymentVerified } from '../services/manager'
import { initializeOrderPayment, processWebhookVerification, reconcilePayments } from '../services/payments'
import {
  generateReportJob,
  pollReportJob,
  pollResearchJob,
  sendOrderDeliveryJob,
  startOrderPreparation,
} from '../services/research'
import {
  sendFollowUpJob,
  sendPaymentLinkEmail,
  handleReplyJob,
  startProspectOutreach,
  sweepFollowUps,
} from '../services/conversations'
import { pollInbox } from '../services/inbox'
import { monitorSupportCases, flagMissedDeliveryTargets, assignSupportCase } from '../services/support'
import { runProspecting } from '../services/prospects'
import { runBackup, runRestoreTest } from '../services/backups'
import { runIntegrationChecks } from '../services/health'
import { runAgentTaskJob } from '../services/agent-chat'

// ---------------------------------------------------------------------------
// Event → workflow dispatch
// ---------------------------------------------------------------------------

export async function dispatchSkylineEvent(event: {
  type: string
  entityType: string | null
  entityId: string | null
  payload: Record<string, any>
  idempotencyKey: string
}): Promise<void> {
  const { type, payload } = event
  switch (type) {
    case 'prospect.qualified': {
      if (!(await getSetting('outreachEnabled'))) return
      if (!payload.prospectId) return
      await enqueue('conversation.outreach', {
        idempotencyKey: `conversation.outreach:${payload.prospectId}`,
        payload: { prospectId: payload.prospectId },
      })
      return
    }
    case 'conversation.reply_received': {
      if (!payload.messageId) return
      await enqueue('conversation.handle_reply', {
        idempotencyKey: `conversation.handle_reply:${payload.messageId}`,
        payload: { messageId: payload.messageId },
      })
      return
    }
    case 'deal.agreed': {
      if (!payload.dealId) return
      await onDealAgreed(payload.dealId)
      return
    }
    case 'order.created': {
      if (!payload.orderId) return
      await enqueue('payment.initialize', {
        idempotencyKey: `payment.initialize:${payload.orderId}`,
        payload: { orderId: payload.orderId },
      })
      return
    }
    case 'payment.verified': {
      await onPaymentVerified(payload)
      return
    }
    case 'support_case.created': {
      if (payload.autoAssign === false || !payload.caseId) return
      await enqueue('support.assign', {
        idempotencyKey: `support.assign:${payload.caseId}`,
        payload: { caseId: payload.caseId },
      })
      return
    }
    default:
      // Research, report, delivery, escalation and resolution events are recorded for audit and reporting.
      return
  }
}

setEventDispatcher(dispatchSkylineEvent)
onJobDead(handleDeadJob)

// ---------------------------------------------------------------------------
// Job handlers
// ---------------------------------------------------------------------------

registerJobHandler('event.dispatch', async (payload) => {
  await dispatchEventRecord(payload.idempotencyKey)
  return { result: { dispatched: payload.idempotencyKey } }
})

registerJobHandler('payment.initialize', async (payload) => {
  const { attempt, reused } = await initializeOrderPayment(String(payload.orderId), { actor: 'central_manager' })
  const order: any = await Order.findById(payload.orderId).lean()
  if (!order) throw new JobRetryError('Order no longer exists', false)
  const email = reused ? { status: 'reused' } : await sendPaymentLinkEmail(order, attempt)
  return { result: { reference: attempt.reference, reused, email: email.status } }
})

registerJobHandler('payment.verify', async (payload) => {
  return { result: await processWebhookVerification(payload as any) }
})

registerJobHandler('order.prepare', async (payload) => {
  return { result: await startOrderPreparation(String(payload.orderId)) }
})

registerJobHandler('research.poll', async (payload) => {
  return { result: await pollResearchJob(payload as any) }
})

registerJobHandler('report.generate', async (payload) => {
  return { result: await generateReportJob(payload as any) }
})

registerJobHandler('report.poll', async (payload) => {
  return { result: await pollReportJob(payload as any) }
})

registerJobHandler('delivery.send', async (payload) => {
  return { result: await sendOrderDeliveryJob(payload as any) }
})

registerJobHandler('conversation.outreach', async (payload) => {
  if (!(await getSetting('outreachEnabled'))) return { skipped: true }
  const prospect: any = await Prospect.findById(payload.prospectId).lean()
  if (!prospect) return { skipped: true }
  if (!['qualified', 'ready_for_conversation'].includes(prospect.qualificationStatus)) return { skipped: true }
  if (!contactReadiness(prospect).ready) return { skipped: true }
  try {
    const result = await startProspectOutreach(String(payload.prospectId), { trigger: 'event' })
    return { result }
  } catch (err) {
    if (err instanceof ConflictError || err instanceof ConfigError) throw new JobRetryError(err.message, false)
    throw err
  }
})

registerJobHandler('conversation.handle_reply', async (payload) => {
  return { result: await handleReplyJob(payload as any) }
})

registerJobHandler('support.assign', async (payload) => {
  const supportCase: any = await SupportCase.findById(payload.caseId).lean()
  if (!supportCase) return { skipped: true }
  if (supportCase.assignedTo) return { skipped: true }
  if (!['new', 'reopened'].includes(supportCase.status)) return { skipped: true }
  const result = await assignSupportCase(String(payload.caseId), {
    actorType: 'agent',
    actorName: 'Central AI Manager',
    reason: 'Automatic assignment from the support queue',
  })
  return { result }
})

registerJobHandler('followup.send', async (payload) => {
  return { result: await sendFollowUpJob(payload as any) }
})

registerJobHandler('followup.sweep', async () => {
  return { result: await sweepFollowUps() }
})

registerJobHandler('prospect.run', async (payload) => {
  const summary = await runProspecting({
    target: payload.target ?? null,
    limit: payload.limit ?? 10,
    trigger: 'ceo',
    userId: payload.userId ?? null,
  })
  return { result: summary }
})

registerJobHandler('agent.task.run', async (payload) => {
  return { result: await runAgentTaskJob(payload as any) }
})

registerJobHandler('inbox.poll', async () => {
  return { result: await pollInbox() }
})

registerJobHandler('payment.reconcile', async () => {
  return { result: await reconcilePayments() }
})

registerJobHandler('support.monitor', async () => {
  const [cases, targets] = await Promise.all([monitorSupportCases(), flagMissedDeliveryTargets()])
  return { result: { cases, missedTargets: targets } }
})

registerJobHandler('health.periodic', async () => {
  const results = await runIntegrationChecks()
  return { result: { verified: results.filter((r) => r.status === 'verified').length, total: results.length } }
})

registerJobHandler('backup.periodic', async () => {
  const backup = await runBackup('scheduler')
  if (backup.status !== 'succeeded') return { result: { backup: backup.status } }
  if (getEnv('MONGODB_RESTORE_TEST_URI') && getEnv('BACKUP_ENCRYPTION_KEY')) {
    const restore = await runRestoreTest('scheduler')
    return { result: { backup: backup.status, restore: restore.status } }
  }
  return { result: { backup: backup.status, restore: 'not_configured' } }
})

registerJobHandler('prospect.periodic', async () => {
  if (!(await getSetting('prospectingScheduleEnabled'))) return { skipped: true }
  const target = await getSetting('targetMarket')
  if (!target?.industries?.length && !target?.profile) return { skipped: true }
  const summary = await runProspecting({ target, limit: 10, trigger: 'schedule' })
  return { result: { created: summary.created } }
})

registerJobHandler('worker.heartbeat', async (payload) => {
  await SystemSetting.updateOne(
    { key: 'workerHeartbeat' },
    {
      $set: {
        value: { at: new Date(), workerId: payload.workerId ?? 'worker', pid: process.pid, env: getEnv('NODE_ENV', 'development') },
        description: 'Last worker heartbeat',
      },
    },
    { upsert: true },
  )
  return { result: { at: new Date().toISOString() } }
})

// ---------------------------------------------------------------------------
// Periodic scheduling (time-bucketed idempotency keys)
// ---------------------------------------------------------------------------

export async function ensurePeriodicJobs(workerId?: string): Promise<void> {
  const now = Date.now()
  const backupHours = Math.max(1, await getSetting('backupIntervalHours'))
  const jobs: { type: string; everyMs: number; maxAttempts: number; payload?: Record<string, unknown> }[] = [
    { type: 'worker.heartbeat', everyMs: 30_000, maxAttempts: 1, payload: { workerId } },
    { type: 'inbox.poll', everyMs: 120_000, maxAttempts: 1 },
    { type: 'payment.reconcile', everyMs: 600_000, maxAttempts: 1 },
    { type: 'followup.sweep', everyMs: 900_000, maxAttempts: 1 },
    { type: 'support.monitor', everyMs: 900_000, maxAttempts: 1 },
    { type: 'health.periodic', everyMs: 3_600_000, maxAttempts: 1 },
    { type: 'backup.periodic', everyMs: backupHours * 3_600_000, maxAttempts: 1 },
    { type: 'prospect.periodic', everyMs: 6 * 3_600_000, maxAttempts: 1 },
  ]
  for (const job of jobs) {
    const bucket = Math.floor(now / job.everyMs)
    await enqueue(job.type, {
      idempotencyKey: `periodic:${job.type}:${bucket}`,
      payload: job.payload ?? {},
      maxAttempts: job.maxAttempts,
    })
  }
}
