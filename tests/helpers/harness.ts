import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { startFakeSmtp, startStubServer } from './stubs'

export interface ApiOptions {
  body?: unknown
  rawBody?: string
  cookies?: Record<string, string>
  csrf?: string
  headers?: Record<string, string>
}

export interface ApiResult {
  status: number
  json: any
  cookies: Record<string, string>
}

export type ApiFn = (method: string, apiPath: string, opts?: ApiOptions) => Promise<ApiResult>

export async function bootHarness(options: { live?: boolean } = {}) {
  const { loadEnvFile } = await import('../../server/config/load-env')
  loadEnvFile(['.env.development.local', '.env.local', '.env'])
  const baseUri = process.env.MONGODB_URI
  if (!baseUri) throw new Error('MONGODB_URI is required for integration tests')

  const { ENV_CATALOGUE } = await import('../../server/config/env')
  const tracked = [...ENV_CATALOGUE.map((e) => e.key), 'CORS_ORIGINS']
  const snapshot: Record<string, string | undefined> = {}
  for (const key of tracked) snapshot[key] = process.env[key]

  const stub = await startStubServer()
  const smtp = await startFakeSmtp(stub.state)
  const { withDatabaseName, connectDb, disconnectDb } = await import('../../server/db/mongoose')
  const baseName = `skyline_test_${Date.now()}_${Math.floor(Math.random() * 1000)}`
  const testUri = withDatabaseName(baseUri, baseName)
  const restoreUri = withDatabaseName(baseUri, `${baseName}_restore`)
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyline-backups-'))

  const set = (key: string, value: string) => {
    process.env[key] = value
  }
  set('SKYLINE_MODE', options.live ? 'live' : 'test')
  set('APP_BASE_URL', 'http://localhost:3000')
  set('FRONTEND_URL', 'http://localhost:3000')
  set('BACKEND_URL', 'http://localhost:3000')
  set('JWT_ACCESS_SECRET', 'integration-test-jwt-secret-0123456789')
  set('JWT_REFRESH_SECRET', 'integration-test-refresh-secret-0123456789')
  set('TOTP_ENCRYPTION_KEY', 'integration-test-totp-key-0123456789')
  set('CEO_SETUP_TOKEN', 'setup-token-integration')
  set('AI_API_BASE_URL', stub.url)
  set('AI_API_KEY', 'stub-ai-key')
  for (const key of [
    'AI_MODEL_CENTRAL_MANAGER',
    'AI_MODEL_PERSONAL_ASSISTANT',
    'AI_MODEL_PROSPECTING',
    'AI_MODEL_CONVERSATION',
    'AI_MODEL_SALES',
    'AI_MODEL_ORDER_PREPARATION',
  ]) {
    set(key, 'stub-model')
  }
  set('SEARXNG_BASE_URL', stub.url)
  set('ENGINE_3_API_URL', stub.url)
  set('ENGINE_3_API_KEY', 'stub-engine3-key')
  set('ENGINE_4_API_URL', stub.url)
  set('ENGINE_4_API_KEY', 'stub-engine4-key')
  set('PAYSTACK_BASE_URL', stub.url)
  set('PAYSTACK_WEBHOOK_SECRET', 'whsec_integration_test')
  set('EMAIL_PROVIDER', 'test-mailbox')
  set('EMAIL_ADDRESS', 'skyline@example.test')
  set('EMAIL_HOST', '127.0.0.1')
  set('EMAIL_PORT', String(smtp.port))
  set('EMAIL_SECURE', 'false')
  set('EMAIL_USER', 'skyline@example.test')
  set('EMAIL_SMTP_PASSWORD', 'smtp-password')
  set('EMAIL_IMAP_HOST', '127.0.0.1')
  set('EMAIL_IMAP_PORT', '1')
  set('EMAIL_IMAP_PASSWORD', 'imap-password')
  set('EMAIL_TEST_ALLOWLIST', 'buyer@example.com,ceo@example.test')
  set('BACKUP_STORAGE_PROVIDER', 'local')
  set('BACKUP_LOCAL_DIR', backupDir)
  set('BACKUP_ENCRYPTION_KEY', 'integration-backup-encryption-key')
  set('MONGODB_RESTORE_TEST_URI', restoreUri)

  if (options.live) {
    set('PAYSTACK_SECRET_KEY', 'sk_live_stub')
    // Fill every remaining live-required variable so the live guard is satisfied.
    for (const spec of ENV_CATALOGUE) {
      if (spec.liveRequired && !process.env[spec.key]) set(spec.key, 'ci-placeholder')
    }
    set('PAYSTACK_SECRET_KEY', 'sk_live_stub')
    set('PAYSTACK_WEBHOOK_SECRET', 'whsec_integration_test')
    set('AI_API_BASE_URL', stub.url)
    set('SEARXNG_BASE_URL', stub.url)
    set('ENGINE_3_API_URL', stub.url)
    set('ENGINE_4_API_URL', stub.url)
    set('EMAIL_HOST', '127.0.0.1')
    set('EMAIL_PORT', String(smtp.port))
    set('BACKUP_LOCAL_DIR', backupDir)
    for (const key of ['AI_MODEL_CENTRAL_MANAGER', 'AI_MODEL_PERSONAL_ASSISTANT', 'AI_MODEL_PROSPECTING', 'AI_MODEL_CONVERSATION', 'AI_MODEL_SALES', 'AI_MODEL_ORDER_PREPARATION']) {
      set(key, 'stub-model')
    }
  } else {
    set('PAYSTACK_SECRET_KEY', 'sk_test_stub')
  }
  set('MONGODB_RESTORE_TEST_URI', restoreUri)

  await connectDb(testUri)
  const { initializeWorkspace, ensureIndexes } = await import('../../server/services/workspace')
  await initializeWorkspace('integration-test')
  await ensureIndexes()
  const { setSetting, ensureDefaultSettings } = await import('../../server/services/settings')
  await ensureDefaultSettings()
  if (options.live) {
    await setSetting('liveActivation', { approvedBy: 'integration', approvedAt: new Date(), attestations: { testsPassed: true, e2ePassed: true } })
  }

  const { app } = await import('../../server/app')
  // The worker process registers job handlers and the event dispatcher; tests run in-process.
  await import('../../server/jobs/handlers')

  const api: ApiFn = async (method, apiPath, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.cookies) headers.cookie = Object.entries(opts.cookies).map(([k, v]) => `${k}=${v}`).join('; ')
    if (opts.csrf) headers['x-csrf-token'] = opts.csrf
    let body: string | undefined
    if (opts.rawBody !== undefined) {
      body = opts.rawBody
      headers['content-type'] = 'application/json'
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body)
      headers['content-type'] = 'application/json'
    }
    const res = await app.fetch(new Request(`http://localhost:3000/api/v1${apiPath}`, { method, headers, body }))
    let json: any = null
    try {
      json = await res.json()
    } catch {
      json = null
    }
    const cookies: Record<string, string> = {}
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';')
      const idx = pair.indexOf('=')
      if (idx > 0) cookies[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1))
    }
    return { status: res.status, json, cookies }
  }

  const drainJobs = async (max = 80): Promise<string[]> => {
    const { claimNextJob, runClaimedJob } = await import('../../server/services/jobs')
    const ran: string[] = []
    for (let i = 0; i < max; i += 1) {
      const job = await claimNextJob('integration-worker')
      if (!job) break
      await runClaimedJob(job, 'integration-worker')
      ran.push(`${job.type}:${job.status}`)
    }
    return ran
  }

  const wipe = async (db: any) => {
    if (!db) return
    try {
      const collections = await db.listCollections().toArray()
      for (const info of collections) {
        if (info.name.startsWith('system.')) continue
        // Atlas forbids dropDatabase for app users but allows dropCollection; this keeps cluster collection quotas free.
        try {
          await db.collection(info.name).drop()
        } catch {
          await db.collection(info.name).deleteMany({}).catch(() => undefined)
        }
      }
    } catch {
      // cleanup is best effort
    }
  }

  const teardown = async () => {
    const mongoose = (await import('mongoose')).default
    await wipe(mongoose.connection.db)
    try {
      const conn = mongoose.createConnection(restoreUri, { serverSelectionTimeoutMS: 5000 })
      await conn.asPromise()
      await wipe(conn.db)
      await conn.close()
    } catch {
      // restore DB may not exist
    }
    await disconnectDb()
    await stub.close()
    await smtp.close()
    for (const key of tracked) {
      if (snapshot[key] === undefined) delete process.env[key]
      else process.env[key] = snapshot[key] as string
    }
  }

  return { api, drainJobs, stub, smtp, teardown, testUri, restoreUri, backupDir, baseName }
}

export async function completeTwoFactor(api: ApiFn, cookies: Record<string, string>, csrf: string): Promise<string[]> {
  const { generate } = await import('otplib')
  const setup = await api('POST', '/auth/2fa/setup', { cookies, csrf })
  if (setup.status !== 200) throw new Error(`2FA setup failed: ${setup.status} ${JSON.stringify(setup.json)}`)
  const token = await generate({ secret: setup.json.data.manualKey })
  const confirm = await api('POST', '/auth/2fa/confirm', { cookies, csrf, body: { code: token } })
  if (confirm.status !== 200) throw new Error(`2FA confirm failed: ${confirm.status} ${JSON.stringify(confirm.json)}`)
  return confirm.json.data.recoveryCodes
}
