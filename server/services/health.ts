import mongoose from 'mongoose'
import { BackupRecord, IntegrationConfig, JobRecord, SystemSetting, WebhookEvent } from '../models'
import { envInventory, getEnv, getMode, missingLiveEnv, paystackKeyMode } from '../config/env'
import { ValidationError } from '../core/errors'
import { aiPing, isAiConfigured } from '../integrations/ai'
import { isSmtpConfigured, isImapConfigured, verifyImap, verifySmtp } from '../integrations/email'
import { engine3Config, engine4Config, engineHealth, isEngine3Configured, isEngine4Configured } from '../integrations/engines'
import { isPaystackConfigured, paystackPing } from '../integrations/paystack'
import { searxngPing, isSearxngConfigured } from '../integrations/searxng'
import { backupStorageStatus } from '../integrations/backup-storage'
import { audit } from './audit'
import { getQueueStats } from './jobs'
import { notifyCeo } from './notifications'
import { deliverOutboundEmail } from './outbound'
import { getAllSettings, getSetting, setSetting } from './settings'

export async function pingDatabase(): Promise<{ ok: boolean; message: string }> {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) return { ok: false, message: 'Database is not connected' }
    await mongoose.connection.db.admin().ping()
    return { ok: true, message: 'MongoDB ping succeeded' }
  } catch (err) {
    return { ok: false, message: `MongoDB ping failed: ${(err as Error).message}` }
  }
}

async function saveIntegration(name: string, label: string, status: 'not_configured' | 'verified' | 'error', message: string, extra: Record<string, unknown> = {}) {
  await IntegrationConfig.updateOne(
    { name },
    {
      $set: { label, status, lastCheckedAt: new Date(), lastResult: { ok: status === 'verified', message, ...extra } },
      $setOnInsert: { name, notes: '' },
    },
    { upsert: true },
  )
}

export async function runIntegrationChecks(actor?: { id: string; name: string }) {
  const results: { name: string; label: string; status: string; message: string }[] = []

  // MongoDB
  const db = await pingDatabase()
  const dbStatus = !getEnv('MONGODB_URI') ? 'not_configured' : db.ok ? 'verified' : 'error'
  await saveIntegration('mongodb', 'MongoDB Atlas', dbStatus, getEnv('MONGODB_URI') ? db.message : 'MONGODB_URI is not configured')
  results.push({ name: 'mongodb', label: 'MongoDB Atlas', status: dbStatus, message: db.message })

  // AI gateway
  if (!isAiConfigured()) {
    await saveIntegration('ai_gateway', 'AI gateway', 'not_configured', 'AI_API_BASE_URL or AI_API_KEY is missing')
    results.push({ name: 'ai_gateway', label: 'AI gateway', status: 'not_configured', message: 'Not configured' })
  } else {
    const ping = await aiPing()
    const models = ping.models ?? []
    const envModels = [
      'AI_MODEL_CENTRAL_MANAGER',
      'AI_MODEL_PERSONAL_ASSISTANT',
      'AI_MODEL_PROSPECTING',
      'AI_MODEL_CONVERSATION',
      'AI_MODEL_SALES',
      'AI_MODEL_ORDER_PREPARATION',
    ]
    const configuredModels = envModels.map((k) => ({ key: k, model: getEnv(k) })).filter((m) => m.model)
    const missingModels = configuredModels.filter((m) => models.length > 0 && !models.includes(m.model))
    const ok = ping.ok && missingModels.length === 0
    const message = !ping.ok
      ? ping.message
      : missingModels.length
        ? `Gateway reachable but models not visible: ${missingModels.map((m) => m.model).join(', ')}`
        : `${ping.message}; all configured agent models are visible`
    await saveIntegration('ai_gateway', 'AI gateway', ok ? 'verified' : 'error', message, { models: models.slice(0, 200) })
    results.push({ name: 'ai_gateway', label: 'AI gateway', status: ok ? 'verified' : 'error', message })
  }

  // SearXNG
  if (!isSearxngConfigured()) {
    await saveIntegration('searxng', 'SearXNG search', 'not_configured', 'SEARXNG_BASE_URL is missing')
    results.push({ name: 'searxng', label: 'SearXNG search', status: 'not_configured', message: 'Not configured' })
  } else {
    const ping = await searxngPing()
    await saveIntegration('searxng', 'SearXNG search', ping.ok ? 'verified' : 'error', ping.message)
    results.push({ name: 'searxng', label: 'SearXNG search', status: ping.ok ? 'verified' : 'error', message: ping.message })
  }

  // Engines 3 & 4
  for (const [name, cfg, configured] of [
    ['engine3', engine3Config(), isEngine3Configured()],
    ['engine4', engine4Config(), isEngine4Configured()],
  ] as const) {
    if (!configured) {
      await saveIntegration(name, cfg.label, 'not_configured', 'API URL or key is missing')
      results.push({ name, label: cfg.label, status: 'not_configured', message: 'Not configured' })
    } else {
      const health = await engineHealth(cfg)
      await saveIntegration(name, cfg.label, health.ok ? 'verified' : 'error', health.message, { startPath: cfg.startPath, statusPath: cfg.statusPath })
      results.push({ name, label: cfg.label, status: health.ok ? 'verified' : 'error', message: health.message })
    }
  }

  // SMTP
  if (!isSmtpConfigured()) {
    await saveIntegration('smtp', 'Email sending (SMTP)', 'not_configured', 'SMTP host, address or password is missing')
    results.push({ name: 'smtp', label: 'Email sending (SMTP)', status: 'not_configured', message: 'Not configured' })
  } else {
    const check = await verifySmtp()
    await saveIntegration('smtp', 'Email sending (SMTP)', check.ok ? 'verified' : 'error', check.message)
    results.push({ name: 'smtp', label: 'Email sending (SMTP)', status: check.ok ? 'verified' : 'error', message: check.message })
  }

  // IMAP
  if (!isImapConfigured()) {
    await saveIntegration('imap', 'Email receiving (IMAP)', 'not_configured', 'IMAP host, user or password is missing')
    results.push({ name: 'imap', label: 'Email receiving (IMAP)', status: 'not_configured', message: 'Not configured' })
  } else {
    const check = await verifyImap()
    await saveIntegration('imap', 'Email receiving (IMAP)', check.ok ? 'verified' : 'error', check.message)
    results.push({ name: 'imap', label: 'Email receiving (IMAP)', status: check.ok ? 'verified' : 'error', message: check.message })
  }

  // Paystack
  if (!isPaystackConfigured()) {
    await saveIntegration('paystack', 'Paystack payments', 'not_configured', 'PAYSTACK_SECRET_KEY is missing')
    results.push({ name: 'paystack', label: 'Paystack payments', status: 'not_configured', message: 'Not configured' })
  } else {
    const ping = await paystackPing()
    const keyMode = paystackKeyMode(getEnv('PAYSTACK_SECRET_KEY'))
    const modeMismatch = (getMode() === 'test' && keyMode !== 'test') || (getMode() === 'live' && keyMode !== 'live')
    const ok = ping.ok && !modeMismatch
    const message = modeMismatch
      ? `Key is ${keyMode} but SKYLINE_MODE is ${getMode()}`
      : `${ping.message} (${keyMode} key)`
    await saveIntegration('paystack', 'Paystack payments', ok ? 'verified' : 'error', message, { keyMode })
    results.push({ name: 'paystack', label: 'Paystack payments', status: ok ? 'verified' : 'error', message })
  }

  // Backup storage
  const backup = backupStorageStatus()
  await saveIntegration('backup_storage', 'Backup storage', backup.configured ? 'verified' : 'not_configured', backup.configured ? `Provider: ${backup.provider}` : backup.reason)
  results.push({ name: 'backup_storage', label: 'Backup storage', status: backup.configured ? 'verified' : 'not_configured', message: backup.configured ? `Provider: ${backup.provider}` : backup.reason })

  await audit({
    actorType: actor ? 'user' : 'system',
    actorId: actor?.id ?? null,
    actorName: actor?.name ?? 'system',
    action: 'health.checks.run',
    summary: `Integration checks: ${results.filter((r) => r.status === 'verified').length}/${results.length} verified`,
    metadata: { results: results.map((r) => ({ name: r.name, status: r.status })) },
  })
  return results
}

export interface ReadinessCheck {
  id: string
  label: string
  passed: boolean
  detail: string
  group: string
}

export async function evaluateLiveReadiness(): Promise<{ ready: boolean; checks: ReadinessCheck[] }> {
  const docs = await IntegrationConfig.find({}).lean()
  const byName = new Map((docs as any[]).map((d) => [d.name, d]))
  const settings = await getAllSettings()
  const db = await pingDatabase()
  const backup = backupStorageStatus()
  const missing = missingLiveEnv()
  const ceo = await mongoose.connection.collection('users').findOne({ role: 'ceo', status: 'active' })
  const ceoUser = ceo ? await (await import('../models')).User.findOne({ _id: (ceo as any)._id }).lean() as any : null
  const latestBackup = await BackupRecord.findOne({ type: 'backup', status: 'succeeded' }).sort({ finishedAt: -1 }).lean() as any
  const latestRestore = await BackupRecord.findOne({ type: 'restore_test', status: 'succeeded' }).sort({ finishedAt: -1 }).lean() as any
  const backupFresh = latestBackup?.finishedAt
    ? Date.now() - new Date(latestBackup.finishedAt).getTime() < 1.5 * Math.max(1, settings.backupIntervalHours) * 3_600_000
    : false
  const status = (name: string) => byName.get(name)?.status as string | undefined
  const keyMode = paystackKeyMode(getEnv('PAYSTACK_SECRET_KEY'))

  const checks: ReadinessCheck[] = []

  checks.push({ id: 'mode', group: 'Runtime', label: 'SKYLINE_MODE is set to live', passed: getMode() === 'live', detail: `Current: ${getMode()}` })
  checks.push({ id: 'env', group: 'Runtime', label: 'All required live environment variables are configured', passed: missing.length === 0, detail: missing.length ? `Missing: ${missing.join(', ')}` : 'All present' })
  checks.push({ id: 'db', group: 'Runtime', label: 'MongoDB reachable', passed: db.ok, detail: db.message })
  checks.push({
    id: 'ceo_2fa',
    group: 'Security',
    label: 'CEO account has two-factor authentication enrolled',
    passed: !!ceoUser?.totpEnabled,
    detail: ceoUser?.totpEnabled ? '2FA active' : 'CEO must enrol 2FA before activation',
  })
  checks.push({
    id: 'ai',
    group: 'Integrations',
    label: 'AI gateway configured, reachable and agent models available',
    passed: isAiConfigured() && status('ai_gateway') === 'verified',
    detail: byName.get('ai_gateway')?.lastResult?.message ?? 'Run integration checks',
  })
  checks.push({
    id: 'searxng',
    group: 'Integrations',
    label: 'SearXNG reachable',
    passed: isSearxngConfigured() && status('searxng') === 'verified',
    detail: byName.get('searxng')?.lastResult?.message ?? 'Run integration checks',
  })
  checks.push({
    id: 'engine3',
    group: 'Integrations',
    label: 'Engine 3 reachable and contract acknowledged',
    passed: isEngine3Configured() && status('engine3') === 'verified' && !!settings.engineContractsAcknowledged,
    detail: !settings.engineContractsAcknowledged ? 'Acknowledge the Engine 3/4 request and response contract after verifying it with the provider docs' : byName.get('engine3')?.lastResult?.message ?? 'Run integration checks',
  })
  checks.push({
    id: 'engine4',
    group: 'Integrations',
    label: 'Engine 4 reachable and contract acknowledged',
    passed: isEngine4Configured() && status('engine4') === 'verified' && !!settings.engineContractsAcknowledged,
    detail: !settings.engineContractsAcknowledged ? 'Acknowledge the Engine 3/4 request and response contract' : byName.get('engine4')?.lastResult?.message ?? 'Run integration checks',
  })
  checks.push({
    id: 'smtp',
    group: 'Email',
    label: 'Email sending verified with a real test message',
    passed: isSmtpConfigured() && status('smtp') === 'verified' && !!settings.emailSendVerifiedAt,
    detail: settings.emailSendVerifiedAt ? `Self-test sent ${new Date(settings.emailSendVerifiedAt).toISOString()}` : 'Run the email self-test in Settings',
  })
  checks.push({
    id: 'imap',
    group: 'Email',
    label: 'Email receiving verified',
    passed: isImapConfigured() && status('imap') === 'verified' && !!settings.emailReceiveVerifiedAt,
    detail: settings.emailReceiveVerifiedAt ? `IMAP verified ${new Date(settings.emailReceiveVerifiedAt).toISOString()}` : 'Run the IMAP verification in Settings',
  })
  checks.push({
    id: 'paystack',
    group: 'Payments',
    label: 'Paystack live key configured, reachable and webhook verification tested',
    passed: keyMode === 'live' && status('paystack') === 'verified' && !!settings.paystackWebhookTestPassedAt,
    detail: keyMode !== 'live'
      ? `Secret key mode is "${keyMode}" (sk_live_… required)`
      : settings.paystackWebhookTestPassedAt
        ? `Test-mode verification succeeded ${new Date(settings.paystackWebhookTestPassedAt).toISOString()}`
        : 'Complete a verified test-mode payment with the webhook to prove verification works',
  })
  checks.push({
    id: 'backup',
    group: 'Resilience',
    label: 'Encrypted backups configured, fresh, and a restore test succeeded',
    passed: backup.configured && backupFresh && !!latestRestore && !!latestBackup,
    detail: !backup.configured
      ? backup.reason
      : !latestBackup
        ? 'No successful backup yet — run one in System'
        : !backupFresh
          ? `Latest backup is stale (${new Date(latestBackup.finishedAt).toISOString()})`
          : !latestRestore
            ? 'No successful restore test yet — run one in System (uses MONGODB_RESTORE_TEST_URI)'
            : `Backup ${new Date(latestBackup.finishedAt).toISOString()}; restore test ${new Date(latestRestore.finishedAt).toISOString()}`,
  })

  return { ready: checks.every((c) => c.passed), checks }
}

export async function runEmailSelfTest(actor: { id: string; name: string; email: string }) {
  if (!isSmtpConfigured()) throw new ValidationError('SMTP is not configured')
  const result = await deliverOutboundEmail({
    to: actor.email,
    subject: 'Skyline AI email verification',
    text: `This is a verification email from Skyline AI to confirm outbound mail works.\n\nSent at ${new Date().toISOString()} for ${actor.name}.`,
    purpose: 'email_self_test',
    allowBeforeLiveActivation: true,
  })
  if (result.status === 'sent') {
    await setSetting('emailSendVerifiedAt', new Date())
    await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'health.email_self_test', summary: 'Outbound email self-test sent' })
  }
  return result
}

export async function runImapVerification(actor: { id: string; name: string }) {
  const check = await verifyImap()
  await saveIntegration('imap', 'Email receiving (IMAP)', check.ok ? 'verified' : 'error', check.message)
  if (check.ok) {
    await setSetting('emailReceiveVerifiedAt', new Date())
    await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'health.imap_verified', summary: 'IMAP connection verified' })
  }
  return check
}

export async function completeLiveActivation(
  actor: { id: string; name: string },
  input: { confirm: boolean; testsPassed: boolean; e2ePassed: boolean },
) {
  if (input.confirm !== true) throw new ValidationError('Confirm that you want to activate live mode')
  if (input.testsPassed !== true) throw new ValidationError('Live activation requires the automated test suite to have passed')
  if (input.e2ePassed !== true) throw new ValidationError('Live activation requires the end-to-end flow to have passed')
  const readiness = await evaluateLiveReadiness()
  const failing = readiness.checks.filter((c) => !c.passed)
  if (failing.length > 0) {
    throw new ValidationError('Live activation is blocked until every check passes', { failing: failing.map((f) => ({ id: f.id, detail: f.detail })) })
  }
  await setSetting('liveActivation', {
    approvedBy: actor.name,
    approvedAt: new Date(),
    attestations: { testsPassed: true, e2ePassed: true },
  })
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'settings.live_activated', summary: 'Live mode activation recorded (tests + end-to-end attested)' })
  await notifyCeo({
    type: 'live_activated',
    priority: 'critical',
    title: 'Live activation recorded',
    body: `${actor.name} activated live operations. Live payments and outbound mail are now permitted by the runtime guards.`,
    link: '/ceo/settings',
    dedupeKey: `live-activated:${Date.now()}`,
  })
  return { activated: true, approvedAt: new Date(), checks: readiness.checks }
}

export async function getHealthOverview() {
  const [db, integrations, queue, deadJobs, worker, backups, readiness, webhookFailures, settings] = await Promise.all([
    pingDatabase(),
    IntegrationConfig.find({}).sort({ name: 1 }).lean(),
    getQueueStats(),
    JobRecord.find({ status: 'dead' }).sort({ finishedAt: -1 }).limit(15).lean(),
    SystemSetting.findOne({ key: 'workerHeartbeat' }).lean(),
    BackupRecord.find({}).sort({ startedAt: -1 }).limit(6).lean(),
    evaluateLiveReadiness(),
    WebhookEvent.find({ $or: [{ status: 'error' }, { signatureValid: false }] }).sort({ receivedAt: -1 }).limit(10).lean(),
    getAllSettings(),
  ])
  const heartbeat = (worker as any)?.value?.at ? new Date((worker as any).value.at) : null
  const workerHealthy = heartbeat ? Date.now() - heartbeat.getTime() < 90_000 : false
  return {
    mode: getMode(),
    database: db,
    integrations,
    queue,
    deadJobs: (deadJobs as any[]).map((j) => ({ id: String(j._id), type: j.type, attempts: j.attempts, lastError: j.lastError, finishedAt: j.finishedAt, payload: j.payload })),
    worker: { lastHeartbeat: heartbeat, healthy: workerHealthy, info: (worker as any)?.value ?? null },
    backups,
    liveReadiness: readiness,
    webhookIssues: webhookFailures,
    aiOperationsPaused: settings.aiOperationsPaused,
    env: envInventory(),
    missingLiveEnv: missingLiveEnv(),
  }
}
