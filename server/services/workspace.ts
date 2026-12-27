import {
  Agent,
  AgentMessage,
  AgentRun,
  AgentTask,
  ApprovalRequest,
  AuditLog,
  BackupRecord,
  CompensationRate,
  CompensationReport,
  Conversation,
  Counter,
  Customer,
  Deal,
  Delivery,
  DirectMessage,
  EmployeeWorkRecord,
  EventRecord,
  IntegrationConfig,
  JobRecord,
  MemoryRecord,
  Message,
  MessageThread,
  Notification,
  Order,
  Package,
  Payment,
  PaymentAttempt,
  Permission,
  Policy,
  PriceVersion,
  Prospect,
  RateLimit,
  RecoveryCode,
  Report,
  ResearchJob,
  Role,
  Session,
  SupportCase,
  SupportCaseEvent,
  SuppressionRecord,
  SystemSetting,
  TotpSecret,
  User,
  WebhookEvent,
} from '../models'
import { PERMISSIONS, ROLE_DEFAULTS, sanitizeRolePermissions } from '../core/permissions'
import { AGENT_DEFINITIONS } from '../agents/definitions'
import { DEFAULT_POLICIES } from '../agents/policies'
import { ensureAgentsSeeded } from './agents'
import { ensureDefaultSettings } from './settings'
import { getEnv, isProduction } from '../config/env'

const ALL_MODELS = [
  Counter, SystemSetting, IntegrationConfig, AuditLog, JobRecord, EventRecord, RateLimit, BackupRecord,
  User, Role, Permission, Session, TotpSecret, RecoveryCode,
  Agent, AgentRun, AgentTask, AgentMessage, ApprovalRequest,
  Prospect, Customer, Conversation, Message, SuppressionRecord, Package, PriceVersion, Deal,
  Order, PaymentAttempt, Payment, WebhookEvent, ResearchJob, Report, Delivery,
  SupportCase, SupportCaseEvent, EmployeeWorkRecord, CompensationRate, CompensationReport,
  Notification, MessageThread, DirectMessage, MemoryRecord, Policy,
]

export async function ensureIndexes(): Promise<void> {
  for (const m of ALL_MODELS) {
    try {
      // syncIndexes drops obsolete indexes (e.g. older sparse-unique indexes that rejected multiple nulls).
      await (m as any).syncIndexes()
    } catch (err) {
      console.error('[v0] index sync issue:', (err as Error).message)
      await (m as any).createIndexes().catch(() => undefined)
    }
  }
}

const INTEGRATION_LABELS: { name: string; label: string }[] = [
  { name: 'mongodb', label: 'MongoDB Atlas' },
  { name: 'ai_gateway', label: 'AI gateway' },
  { name: 'searxng', label: 'SearXNG search' },
  { name: 'engine3', label: 'Engine 3 (research)' },
  { name: 'engine4', label: 'Engine 4 (report)' },
  { name: 'smtp', label: 'Email sending (SMTP)' },
  { name: 'imap', label: 'Email receiving (IMAP)' },
  { name: 'paystack', label: 'Paystack payments' },
  { name: 'backup_storage', label: 'Backup storage' },
]

export async function initializeWorkspace(actorName = 'system'): Promise<void> {
  // Permission catalogue
  await Promise.all(
    PERMISSIONS.map((p) =>
      Permission.updateOne(
        { key: p.key },
        { $set: { label: p.label, group: p.group, ceoOnly: !!p.ceoOnly }, $setOnInsert: { key: p.key } },
        { upsert: true },
      ),
    ),
  )

  // System roles (custom CEO edits are preserved; untouched system roles track the current defaults)
  for (const [key, def] of Object.entries(ROLE_DEFAULTS)) {
    const permissions = key === 'ceo' ? ['*'] : sanitizeRolePermissions(def.permissions).allowed
    await Role.updateOne(
      { key },
      {
        $setOnInsert: {
          key,
          name: def.name,
          description: def.description,
          permissions,
          system: true,
          updatedBy: 'system',
        },
      },
      { upsert: true },
    )
    await Role.updateOne({ key, updatedBy: 'system' }, { $set: { permissions, name: def.name, description: def.description } })
  }

  await ensureAgentsSeeded()
  await ensureDefaultSettings()

  await Promise.all(
    INTEGRATION_LABELS.map(({ name, label }) =>
      IntegrationConfig.updateOne(
        { name },
        { $setOnInsert: { name, label, status: 'not_configured', lastResult: null, notes: '' } },
        { upsert: true },
      ),
    ),
  )

  // Version 1 policies — CEO edits create new versions, old versions are archived.
  for (const p of DEFAULT_POLICIES) {
    const exists = await Policy.exists({ key: p.key, version: 1 })
    if (!exists) {
      await Policy.create({
        key: p.key,
        version: 1,
        title: p.title,
        content: p.content,
        status: 'active',
        approvedBy: actorName,
        effectiveAt: new Date(),
      })
    }
  }
}

export async function getSetupState(): Promise<{
  hasCeo: boolean
  setupAllowed: boolean
  requiresToken: boolean
  reason: string
}> {
  const hasCeo = !!(await User.exists({ role: 'ceo' }))
  if (hasCeo) return { hasCeo: true, setupAllowed: false, requiresToken: false, reason: 'CEO account already exists' }
  const requiresToken = getEnv('CEO_SETUP_TOKEN') !== ''
  if (!requiresToken && isProduction()) {
    return {
      hasCeo: false,
      setupAllowed: false,
      requiresToken: true,
      reason: 'Set CEO_SETUP_TOKEN before creating the CEO account in production',
    }
  }
  return {
    hasCeo: false,
    setupAllowed: true,
    requiresToken,
    reason: requiresToken ? 'Enter the CEO setup token to create the first CEO account' : 'Create the first CEO account',
  }
}

export { AGENT_DEFINITIONS }
