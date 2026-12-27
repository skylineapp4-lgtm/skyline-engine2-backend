export type SkylineMode = 'test' | 'live'

export interface EnvVarSpec {
  key: string
  group: string
  secret: boolean
  liveRequired: boolean
  note: string
}

export const ENV_CATALOGUE: EnvVarSpec[] = [
  { key: 'NODE_ENV', group: 'Application', secret: false, liveRequired: false, note: 'Runtime environment.' },
  { key: 'SKYLINE_MODE', group: 'Application', secret: false, liveRequired: true, note: 'Top-level mode: test or live.' },
  { key: 'APP_BASE_URL', group: 'Application', secret: false, liveRequired: true, note: 'Public URL of the deployed app.' },
  { key: 'FRONTEND_URL', group: 'Application', secret: false, liveRequired: true, note: 'Frontend origin (Vercel).' },
  { key: 'BACKEND_URL', group: 'Application', secret: false, liveRequired: true, note: 'Backend/API origin (Render or Vercel).' },
  { key: 'PORT', group: 'Application', secret: false, liveRequired: false, note: 'Port for the standalone Node backend.' },

  { key: 'MONGODB_URI', group: 'Database', secret: true, liveRequired: true, note: 'MongoDB Atlas connection string.' },
  { key: 'MONGODB_RESTORE_TEST_URI', group: 'Database', secret: true, liveRequired: true, note: 'Separate non-production database for restore tests.' },

  { key: 'JWT_ACCESS_SECRET', group: 'Authentication', secret: true, liveRequired: true, note: 'Signs session tokens (32+ random bytes).' },
  { key: 'JWT_REFRESH_SECRET', group: 'Authentication', secret: true, liveRequired: true, note: 'Reserved for refresh-token signing.' },
  { key: 'JWT_ACCESS_TTL', group: 'Authentication', secret: false, liveRequired: false, note: 'Session token lifetime label (sessions are bounded by session TTL).' },
  { key: 'JWT_REFRESH_TTL', group: 'Authentication', secret: false, liveRequired: false, note: 'Reserved refresh lifetime label.' },
  { key: 'TOTP_ENCRYPTION_KEY', group: 'Authentication', secret: true, liveRequired: true, note: 'Encrypts TOTP secrets at rest (32+ random bytes).' },
  { key: 'CEO_SETUP_TOKEN', group: 'Authentication', secret: true, liveRequired: true, note: 'One-time token guarding first CEO account creation.' },

  { key: 'AI_API_BASE_URL', group: 'AI gateway', secret: false, liveRequired: true, note: 'OpenAI-compatible base URL, e.g. https://apinext.bond/v1' },
  { key: 'AI_API_KEY', group: 'AI gateway', secret: true, liveRequired: true, note: 'Bearer token for the AI gateway.' },
  { key: 'AI_MODEL_CENTRAL_MANAGER', group: 'AI gateway', secret: false, liveRequired: true, note: 'Approved model ID for the Central AI Manager.' },
  { key: 'AI_MODEL_PERSONAL_ASSISTANT', group: 'AI gateway', secret: false, liveRequired: true, note: 'Approved model ID for the Personal AI Assistant.' },
  { key: 'AI_MODEL_PROSPECTING', group: 'AI gateway', secret: false, liveRequired: true, note: 'Approved model ID for the Prospecting Agent.' },
  { key: 'AI_MODEL_CONVERSATION', group: 'AI gateway', secret: false, liveRequired: true, note: 'Approved model ID for the Conversation Agent.' },
  { key: 'AI_MODEL_SALES', group: 'AI gateway', secret: false, liveRequired: true, note: 'Approved model ID for the Sales Agent.' },
  { key: 'AI_MODEL_ORDER_PREPARATION', group: 'AI gateway', secret: false, liveRequired: true, note: 'Approved model ID for the Order Preparation Agent.' },

  { key: 'SEARXNG_BASE_URL', group: 'Search', secret: false, liveRequired: true, note: 'SearXNG instance base URL (JSON format enabled).' },

  { key: 'ENGINE_3_API_URL', group: 'Engine 3 (research)', secret: false, liveRequired: true, note: 'Base URL of the research engine API.' },
  { key: 'ENGINE_3_API_KEY', group: 'Engine 3 (research)', secret: true, liveRequired: true, note: 'Bearer key for Engine 3.' },
  { key: 'ENGINE_3_START_PATH', group: 'Engine 3 (research)', secret: false, liveRequired: false, note: 'Job start path (verify against Engine 3 contract). Default /jobs.' },
  { key: 'ENGINE_3_STATUS_PATH', group: 'Engine 3 (research)', secret: false, liveRequired: false, note: 'Job status path with {jobId}. Default /jobs/{jobId}.' },
  { key: 'ENGINE_3_HEALTH_PATH', group: 'Engine 3 (research)', secret: false, liveRequired: false, note: 'Health path. Default /health.' },

  { key: 'ENGINE_4_API_URL', group: 'Engine 4 (reports)', secret: false, liveRequired: true, note: 'Base URL of the report generation engine API.' },
  { key: 'ENGINE_4_API_KEY', group: 'Engine 4 (reports)', secret: true, liveRequired: true, note: 'Bearer key for Engine 4.' },
  { key: 'ENGINE_4_START_PATH', group: 'Engine 4 (reports)', secret: false, liveRequired: false, note: 'Report start path (verify against Engine 4 contract). Default /reports.' },
  { key: 'ENGINE_4_STATUS_PATH', group: 'Engine 4 (reports)', secret: false, liveRequired: false, note: 'Report status path with {reportId}. Default /reports/{reportId}.' },
  { key: 'ENGINE_4_HEALTH_PATH', group: 'Engine 4 (reports)', secret: false, liveRequired: false, note: 'Health path. Default /health.' },

  { key: 'EMAIL_PROVIDER', group: 'Email', secret: false, liveRequired: true, note: 'Mailbox provider label (e.g. skylinehq-mailbox).' },
  { key: 'EMAIL_ADDRESS', group: 'Email', secret: false, liveRequired: true, note: 'Skyline domain mailbox address.' },
  { key: 'EMAIL_PASSWORD', group: 'Email', secret: true, liveRequired: false, note: 'Shared mailbox password if SMTP/IMAP share credentials.' },
  { key: 'EMAIL_FROM_NAME', group: 'Email', secret: false, liveRequired: false, note: 'Display name, default Skyline AI.' },
  { key: 'EMAIL_REPLY_TO', group: 'Email', secret: false, liveRequired: false, note: 'Reply-To address, defaults to EMAIL_ADDRESS.' },
  { key: 'EMAIL_HOST', group: 'Email', secret: false, liveRequired: true, note: 'SMTP host.' },
  { key: 'EMAIL_PORT', group: 'Email', secret: false, liveRequired: true, note: 'SMTP port (465 secure or 587 STARTTLS).' },
  { key: 'EMAIL_SECURE', group: 'Email', secret: false, liveRequired: false, note: 'true for implicit TLS (465).' },
  { key: 'EMAIL_USER', group: 'Email', secret: false, liveRequired: false, note: 'SMTP username, defaults to EMAIL_ADDRESS.' },
  { key: 'EMAIL_SMTP_PASSWORD', group: 'Email', secret: true, liveRequired: true, note: 'SMTP password.' },
  { key: 'EMAIL_IMAP_HOST', group: 'Email', secret: false, liveRequired: true, note: 'IMAP host.' },
  { key: 'EMAIL_IMAP_PORT', group: 'Email', secret: false, liveRequired: true, note: 'IMAP port (993).' },
  { key: 'EMAIL_IMAP_SECURE', group: 'Email', secret: false, liveRequired: false, note: 'true for implicit TLS (993).' },
  { key: 'EMAIL_IMAP_USER', group: 'Email', secret: false, liveRequired: false, note: 'IMAP username, defaults to EMAIL_ADDRESS.' },
  { key: 'EMAIL_IMAP_PASSWORD', group: 'Email', secret: true, liveRequired: true, note: 'IMAP password.' },
  { key: 'EMAIL_TEST_ALLOWLIST', group: 'Email', secret: false, liveRequired: false, note: 'Comma-separated recipients allowed to receive mail while SKYLINE_MODE=test.' },

  { key: 'PAYSTACK_SECRET_KEY', group: 'Paystack', secret: true, liveRequired: true, note: 'Paystack secret key. Test mode requires sk_test_, live requires sk_live_.' },
  { key: 'PAYSTACK_BASE_URL', group: 'Paystack', secret: false, liveRequired: false, note: 'Default https://api.paystack.co' },
  { key: 'PAYSTACK_WEBHOOK_SECRET', group: 'Paystack', secret: true, liveRequired: false, note: 'Optional separate webhook signing secret; defaults to PAYSTACK_SECRET_KEY.' },

  { key: 'BACKUP_STORAGE_PROVIDER', group: 'Backup storage', secret: false, liveRequired: true, note: 's3, vercel-blob or local.' },
  { key: 'BACKUP_STORAGE_BUCKET', group: 'Backup storage', secret: false, liveRequired: false, note: 'Bucket for s3 provider.' },
  { key: 'BACKUP_STORAGE_REGION', group: 'Backup storage', secret: false, liveRequired: false, note: 'Region for s3 provider.' },
  { key: 'BACKUP_STORAGE_ACCESS_KEY', group: 'Backup storage', secret: true, liveRequired: false, note: 'Access key for s3 provider.' },
  { key: 'BACKUP_STORAGE_SECRET_KEY', group: 'Backup storage', secret: true, liveRequired: false, note: 'Secret key for s3 provider.' },
  { key: 'BACKUP_LOCAL_DIR', group: 'Backup storage', secret: false, liveRequired: false, note: 'Directory for local backup provider.' },
  { key: 'BACKUP_ENCRYPTION_KEY', group: 'Backup storage', secret: true, liveRequired: true, note: 'AES-256-GCM key material for encrypting backup artifacts.' },
  { key: 'BLOB_READ_WRITE_TOKEN', group: 'Backup storage', secret: true, liveRequired: false, note: 'Supplied automatically when Vercel Blob is connected.' },

  { key: 'EMPLOYEE_SESSION_TTL_MINUTES', group: 'Operational settings', secret: false, liveRequired: false, note: 'Employee session lifetime in minutes (default 60).' },
  { key: 'SUPPORT_CASE_ALERT_HOURS', group: 'Operational settings', secret: false, liveRequired: false, note: 'Hours without case progress before CEO alert (default 12).' },
  { key: 'SUPPORT_CASE_TRANSFER_HOURS', group: 'Operational settings', secret: false, liveRequired: false, note: 'Hours unresolved before transfer to CEO (default 24).' },
  { key: 'SUPPORT_CASE_ESCALATION_ENABLED', group: 'Operational settings', secret: false, liveRequired: false, note: 'Enable the stale-case alert/transfer policy (default false).' },
  { key: 'BACKUP_SCHEDULE', group: 'Operational settings', secret: false, liveRequired: false, note: 'Cron-style label, default 0 2 * * * (daily 02:00 UTC).' },
  { key: 'LOG_LEVEL', group: 'Operational settings', secret: false, liveRequired: false, note: 'info or debug.' },
]

export function getEnv(key: string, fallback = ''): string {
  const value = process.env[key]
  return value === undefined || value === '' ? fallback : value
}

export function hasEnv(...keys: string[]): boolean {
  return keys.every((k) => getEnv(k) !== '')
}

export function missingEnv(keys: string[]): string[] {
  return keys.filter((k) => getEnv(k) === '')
}

export function getMode(): SkylineMode {
  return getEnv('SKYLINE_MODE') === 'live' ? 'live' : 'test'
}

export function isProduction(): boolean {
  return getEnv('NODE_ENV') === 'production'
}

export function getNumberEnv(key: string, fallback: number): number {
  const parsed = Number(getEnv(key))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function getBoolEnv(key: string, fallback = false): boolean {
  const raw = getEnv(key).toLowerCase()
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  return fallback
}

export function envInventory() {
  return ENV_CATALOGUE.map((spec) => ({
    key: spec.key,
    group: spec.group,
    secret: spec.secret,
    liveRequired: spec.liveRequired,
    note: spec.note,
    present: getEnv(spec.key) !== '',
    liveMissing: spec.liveRequired && getEnv(spec.key) === '',
  }))
}

export function missingLiveEnv(): string[] {
  return ENV_CATALOGUE.filter((s) => s.liveRequired && getEnv(s.key) === '').map((s) => s.key)
}

/** Test mode must never use live payment credentials and vice versa. */
export function paystackKeyMode(key: string): 'test' | 'live' | 'unknown' {
  if (key.startsWith('sk_test_') || key.startsWith('pk_test_')) return 'test'
  if (key.startsWith('sk_live_')) return 'live'
  return 'unknown'
}
