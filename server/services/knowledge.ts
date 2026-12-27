import { MemoryRecord, Policy } from '../models'
import { NotFoundError, ValidationError } from '../core/errors'
import { audit } from './audit'

export async function listMemory(filter: { layer?: string; type?: string; status?: string } = {}, limit = 100) {
  const query: Record<string, unknown> = {}
  if (filter.layer) query.layer = filter.layer
  if (filter.type) query.type = filter.type
  if (filter.status) query.status = filter.status
  return MemoryRecord.find(query).sort({ createdAt: -1 }).limit(limit).lean()
}

export async function addMemory(
  actor: { id: string; name: string },
  input: {
    layer: 'agent' | 'business' | 'customer' | 'prospect' | 'order' | 'support'
    scopeId?: string | null
    type: 'verified_fact' | 'source_observation' | 'ai_interpretation' | 'hypothesis' | 'human_policy'
    content: string
    source?: string
  },
) {
  if (!input.content || input.content.trim().length < 3) throw new ValidationError('Memory content is required')
  const record = await MemoryRecord.create({
    layer: input.layer,
    scopeId: input.scopeId ?? null,
    type: input.type,
    content: input.content.trim().slice(0, 4000),
    source: input.source ?? `CEO entry by ${actor.name}`,
    author: { type: 'user', id: actor.id },
    status: input.type === 'hypothesis' ? 'pending_review' : 'active',
    reviewStatus: input.type === 'hypothesis' ? 'pending' : 'not_required',
  })
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'memory.created',
    entityType: 'memory',
    entityId: String(record._id),
    summary: `Added ${input.type} memory (${input.layer})`,
  })
  return record.toObject()
}

/** Supersedes an old record instead of overwriting history. */
export async function supersedeMemory(
  actor: { id: string; name: string },
  id: string,
  input: { content: string; type?: string; source?: string },
) {
  const old = await MemoryRecord.findById(id)
  if (!old) throw new NotFoundError('Memory record not found')
  if (old.status === 'superseded') throw new ValidationError('This memory record is already superseded')
  if (!input.content?.trim()) throw new ValidationError('Replacement content is required')
  const replacement = await MemoryRecord.create({
    layer: old.layer,
    scopeId: old.scopeId,
    type: input.type ?? old.type,
    content: input.content.trim().slice(0, 4000),
    source: input.source ?? `Superseded by ${actor.name}`,
    author: { type: 'user', id: actor.id },
    status: 'active',
    reviewStatus: 'not_required',
  })
  old.status = 'superseded'
  old.supersededBy = replacement._id as any
  await old.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'memory.superseded',
    entityType: 'memory',
    entityId: String(old._id),
    summary: 'Memory record superseded with a new version',
  })
  return replacement.toObject()
}

/** Agent-written notes are always stored as interpretations, never as verified facts. */
export async function recordAgentObservation(input: {
  layer: 'agent' | 'business' | 'customer' | 'prospect' | 'order' | 'support'
  scopeId?: string | null
  content: string
  source: string
  type?: 'ai_interpretation' | 'source_observation' | 'hypothesis'
}) {
  if (!input.content?.trim()) return null
  return MemoryRecord.create({
    layer: input.layer,
    scopeId: input.scopeId ?? null,
    type: input.type ?? 'ai_interpretation',
    content: input.content.trim().slice(0, 2000),
    source: input.source,
    author: { type: 'agent', id: 'system' },
    status: 'active',
    reviewStatus: 'not_required',
  })
}

export async function getBusinessKnowledge(): Promise<string[]> {
  const records = await MemoryRecord.find({
    status: 'active',
    $or: [{ layer: 'business' }, { layer: 'agent', type: { $in: ['verified_fact', 'human_policy'] } }],
  })
    .sort({ createdAt: -1 })
    .limit(40)
    .lean()
  return (records as any[]).map((r) => `[${r.type}] ${r.content}${r.source ? ` (source: ${r.source})` : ''}`)
}

export async function listPolicies(includeArchived = false) {
  const query = includeArchived ? {} : { status: { $in: ['active', 'draft'] } }
  const policies = await Policy.find(query).sort({ key: 1, version: -1 }).lean()
  return policies
}

export async function getActivePolicy(key: string) {
  const policy = await Policy.findOne({ key, status: 'active' }).sort({ version: -1 }).lean()
  if (!policy) throw new NotFoundError('Policy not found')
  return policy
}

export async function getActivePolicyText(): Promise<string> {
  const policies = await Policy.find({ status: 'active' }).sort({ key: 1 }).lean()
  return (policies as any[])
    .map((p) => `### ${p.title} (${p.key} v${p.version})\n${p.content}`)
    .join('\n\n')
    .slice(0, 12_000)
}

export async function createPolicyVersion(
  actor: { id: string; name: string },
  input: { key: string; title: string; content: string },
) {
  const key = (input.key ?? '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')
  if (!key) throw new ValidationError('Policy key is required')
  if (!input.title?.trim() || !input.content?.trim()) throw new ValidationError('Title and content are required')
  const latest = await Policy.findOne({ key }).sort({ version: -1 }).lean() as any
  const version = (latest?.version ?? 0) + 1
  await Policy.updateMany({ key, status: 'active' }, { $set: { status: 'archived' } })
  const policy = await Policy.create({
    key,
    version,
    title: input.title.trim(),
    content: input.content.trim(),
    status: 'active',
    approvedBy: actor.name,
    effectiveAt: new Date(),
    replacesVersion: latest?.version ?? null,
  })
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'policy.published',
    entityType: 'policy',
    entityId: key,
    summary: `Published ${input.title} v${version}`,
  })
  return policy.toObject()
}

export async function rollbackPolicy(actor: { id: string; name: string }, key: string, version: number) {
  const target = await Policy.findOne({ key, version })
  if (!target) throw new NotFoundError('Policy version not found')
  if (target.status === 'active') throw new ValidationError('That version is already active')
  await Policy.updateMany({ key, status: 'active' }, { $set: { status: 'archived' } })
  target.status = 'active'
  target.approvedBy = actor.name
  target.effectiveAt = new Date()
  await target.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'policy.rolled_back',
    entityType: 'policy',
    entityId: key,
    summary: `Rolled back to v${version}`,
  })
  return target.toObject()
}
