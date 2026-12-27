import { AuditLog } from '../models'
import { redactSecrets } from '../core/crypto'

export interface AuditInput {
  actorType: 'user' | 'agent' | 'system' | 'webhook'
  actorId?: string | null
  actorName?: string
  action: string
  entityType?: string | null
  entityId?: string | null
  summary?: string
  metadata?: unknown
  ip?: string | null
  userAgent?: string | null
}

export async function audit(input: AuditInput): Promise<void> {
  try {
    await AuditLog.create({
      actorType: input.actorType,
      actorId: input.actorId ? String(input.actorId) : null,
      actorName: input.actorName ?? '',
      action: input.action,
      entityType: input.entityType ?? null,
      entityId: input.entityId ? String(input.entityId) : null,
      summary: input.summary ?? '',
      metadata: input.metadata ? redactSecrets(input.metadata) : null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
  } catch (err) {
    console.error('[v0] audit write failed:', (err as Error).message)
  }
}

export function systemAudit(action: string, summary: string, entityType?: string, entityId?: string, metadata?: unknown) {
  return audit({ actorType: 'system', actorName: 'system', action, summary, entityType, entityId, metadata })
}
