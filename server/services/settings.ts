import { SystemSetting } from '../models'
import { getBoolEnv, getNumberEnv } from '../config/env'

export function defaultSettings() {
  return {
    aiOperationsPaused: false,
    outreachEnabled: false,
    prospectingScheduleEnabled: false,
    supportEscalationEnabled: getBoolEnv('SUPPORT_CASE_ESCALATION_ENABLED', false),
    supportCaseAlertHours: getNumberEnv('SUPPORT_CASE_ALERT_HOURS', 12),
    supportCaseTransferHours: getNumberEnv('SUPPORT_CASE_TRANSFER_HOURS', 24),
    maxFollowUps: 2,
    followUpIntervalHours: 72,
    postDeliveryFollowUpEnabled: true,
    outreachDailyLimit: 30,
    prospectDailyTarget: 50,
    supportCaseCapacityPerEmployee: 5,
    employeeSessionTtlMinutes: getNumberEnv('EMPLOYEE_SESSION_TTL_MINUTES', 60),
    ceoSessionTtlMinutes: 720,
    backupIntervalHours: getNumberEnv('BACKUP_INTERVAL_HOURS', 24),
    targetMarket: { industries: [] as string[], countries: [] as string[], profile: '' },
    engineContractsAcknowledged: false,
    emailSendVerifiedAt: null as Date | null,
    emailReceiveVerifiedAt: null as Date | null,
    paystackWebhookTestPassedAt: null as Date | null,
    liveActivation: null as null | {
      approvedBy: string
      approvedAt: Date
      attestations: Record<string, boolean>
    },
  }
}

export type WorkspaceSettings = ReturnType<typeof defaultSettings>

export const EDITABLE_SETTING_KEYS = [
  'aiOperationsPaused',
  'outreachEnabled',
  'prospectingScheduleEnabled',
  'supportEscalationEnabled',
  'supportCaseAlertHours',
  'supportCaseTransferHours',
  'maxFollowUps',
  'followUpIntervalHours',
  'postDeliveryFollowUpEnabled',
  'outreachDailyLimit',
  'prospectDailyTarget',
  'supportCaseCapacityPerEmployee',
  'employeeSessionTtlMinutes',
  'ceoSessionTtlMinutes',
  'backupIntervalHours',
  'targetMarket',
  'engineContractsAcknowledged',
] as const

export async function ensureDefaultSettings(): Promise<void> {
  const defaults = defaultSettings() as Record<string, unknown>
  await Promise.all(
    Object.entries(defaults).map(([key, value]) =>
      SystemSetting.updateOne({ key }, { $setOnInsert: { key, value } }, { upsert: true }),
    ),
  )
}

export async function getSetting<K extends keyof WorkspaceSettings>(key: K): Promise<WorkspaceSettings[K]> {
  const doc = await SystemSetting.findOne({ key: key as string }).lean()
  const defaults = defaultSettings()
  if (!doc) return defaults[key]
  return (doc as { value: WorkspaceSettings[K] }).value ?? defaults[key]
}

export async function setSetting(key: keyof WorkspaceSettings | string, value: unknown, updatedBy = 'system'): Promise<void> {
  await SystemSetting.updateOne(
    { key: String(key) },
    { $set: { value, updatedBy, description: '' } },
    { upsert: true },
  )
}

export async function getAllSettings(): Promise<WorkspaceSettings> {
  const docs = await SystemSetting.find({}).lean()
  const defaults = defaultSettings() as Record<string, unknown>
  const out: Record<string, unknown> = { ...defaults }
  for (const doc of docs as { key: string; value: unknown }[]) out[doc.key] = doc.value
  return out as WorkspaceSettings
}
