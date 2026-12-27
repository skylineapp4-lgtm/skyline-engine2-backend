import type { ZodType } from 'zod'
import { Agent, AgentRun } from '../models'
import { getEnv } from '../config/env'
import { AppError, ConfigError } from '../core/errors'
import { aiJson, isAiConfigured } from '../integrations/ai'
import { AGENT_DEFINITIONS, type AgentDefinition } from '../agents/definitions'
import { getSetting } from './settings'
import { audit } from './audit'

export async function ensureAgentsSeeded(): Promise<void> {
  for (const def of AGENT_DEFINITIONS) {
    await Agent.updateOne(
      { key: def.key },
      {
        $setOnInsert: {
          key: def.key,
          name: def.name,
          role: def.role,
          description: def.description,
          instructions: def.instructions,
          instructionsVersion: 1,
          modelEnvVar: def.modelEnvVar,
          modelOverride: '',
          allowedTools: def.allowedTools,
          deniedActions: def.deniedActions,
          allowedDataScopes: def.allowedDataScopes,
          approvalRequiredFor: def.approvalRequiredFor,
          limits: def.limits,
          status: 'active',
          supervisedBy: 'central_manager',
          testCases: def.testCases,
          createdBy: 'system',
        },
      },
      { upsert: true },
    )
  }
}

export function getAgentDefinition(key: string): AgentDefinition | undefined {
  return AGENT_DEFINITIONS.find((d) => d.key === key)
}

export async function getAgentByKey(key: string): Promise<any> {
  const agent = await Agent.findOne({ key }).lean()
  if (!agent) throw new AppError(`Unknown agent: ${key}`, { status: 404, code: 'agent_not_found' })
  return agent
}

export function resolveModel(agent: any): string {
  return (agent.modelOverride || getEnv(agent.modelEnvVar) || '').trim()
}

export function agentHealth(agent: any): { ready: boolean; reasons: string[]; model: string } {
  const reasons: string[] = []
  const model = resolveModel(agent)
  if (!isAiConfigured()) reasons.push('AI gateway credentials are not configured')
  if (!model) reasons.push(`No model configured (${agent.modelEnvVar})`)
  if (agent.status === 'paused') reasons.push('Agent is paused')
  return { ready: reasons.length === 0, reasons, model }
}

export async function listAgentsWithHealth(): Promise<any[]> {
  const agents = await Agent.find({}).sort({ key: 1 }).lean()
  const paused = await getSetting('aiOperationsPaused')
  return (agents as any[]).map((agent) => {
    const health = agentHealth(agent)
    const reasons = [...health.reasons]
    if (paused) reasons.unshift('AI operations are paused by the CEO')
    return { ...agent, model: health.model, health: { ready: reasons.length === 0, reasons } }
  })
}

export class AgentOutputError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { status: 502, code: 'agent_output_invalid', details })
  }
}

/**
 * Runs one structured agent call: creates an AgentRun record, calls the AI
 * gateway with retries, validates the JSON output against a schema and stores it.
 * Agents whose AI configuration or model is missing fail closed.
 */
export async function runAgent<T>(opts: {
  agentKey: string
  taskType: string
  system: string
  user: string
  schema: ZodType<T>
  relatedType?: string | null
  relatedId?: string | null
  trigger?: string
  userId?: string | null
  inputSummary?: string
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  maxAttempts?: number
}): Promise<{ runId: string; data: T; model: string; usage: unknown }> {
  const agent = await getAgentByKey(opts.agentKey)
  if (agent.status === 'paused') throw new AppError(`${agent.name} is paused`, { status: 409, code: 'agent_paused' })
  if (await getSetting('aiOperationsPaused')) {
    throw new AppError('AI operations are paused by the CEO', { status: 409, code: 'ai_paused' })
  }
  const model = resolveModel(agent)
  if (!isAiConfigured() || !model) {
    const reasons = agentHealth(agent).reasons
    throw new ConfigError(`${agent.name} is not ready: ${reasons.join('; ')}`)
  }

  const startedAt = Date.now()
  const run = await AgentRun.create({
    agentKey: opts.agentKey,
    taskType: opts.taskType,
    trigger: opts.trigger ?? 'workflow',
    status: 'running',
    model,
    relatedType: opts.relatedType ?? null,
    relatedId: opts.relatedId ?? null,
    inputSummary: (opts.inputSummary ?? '').slice(0, 500),
    userId: opts.userId ?? null,
  })

  const maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? agent.limits?.maxAttempts ?? 2, 3))
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await aiJson<unknown>({
        model,
        system: `${opts.system}\n\n${agent.instructions}`,
        user: opts.user,
        temperature: opts.temperature ?? 0.2,
        maxTokens: opts.maxTokens ?? agent.limits?.maxTokens ?? 1500,
        timeoutMs: opts.timeoutMs ?? agent.limits?.timeoutMs ?? 45000,
      })
      const parsed = opts.schema.safeParse(res.data)
      if (!parsed.success) {
        lastError = new AgentOutputError(`${agent.name} returned output that failed validation`, {
          issues: parsed.error.issues?.slice(0, 8),
        })
      } else {
        await AgentRun.updateOne(
          { _id: run._id },
          {
            $set: {
              status: 'succeeded',
              output: parsed.data,
              usage: res.usage,
              durationMs: Date.now() - startedAt,
              error: null,
            },
          },
        )
        await Agent.updateOne({ key: opts.agentKey }, { $set: { lastRunAt: new Date(), lastError: null } })
        return { runId: String(run._id), data: parsed.data, model: res.model, usage: res.usage }
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
    }
    const retryable = (lastError as any)?.retryable !== false && !(lastError instanceof AgentOutputError)
    if (!retryable || attempt === maxAttempts) break
    await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
  }

  const message = lastError?.message ?? 'Agent run failed'
  await AgentRun.updateOne(
    { _id: run._id },
    { $set: { status: 'failed', error: message.slice(0, 1000), durationMs: Date.now() - startedAt } },
  )
  await Agent.updateOne({ key: opts.agentKey }, { $set: { lastError: message.slice(0, 500) } })
  await audit({
    actorType: 'agent',
    actorName: agent.name,
    action: 'agent.run.failed',
    entityType: opts.relatedType ?? 'agent',
    entityId: opts.relatedId ?? opts.agentKey,
    summary: `${opts.taskType} failed: ${message.slice(0, 200)}`,
  })
  if (lastError instanceof AppError) throw lastError
  throw new AppError(message, { status: 502, code: 'agent_failed' })
}

export async function updateAgent(
  key: string,
  updates: { instructions?: string; modelOverride?: string; status?: 'active' | 'paused' },
  actor: { id: string; name: string },
): Promise<any> {
  const agent = await Agent.findOne({ key })
  if (!agent) throw new AppError(`Unknown agent: ${key}`, { status: 404, code: 'agent_not_found' })
  if (updates.instructions !== undefined) {
    if (updates.instructions.trim().length < 40) {
      throw new AppError('Instructions are too short', { status: 422, code: 'validation_error' })
    }
    agent.instructions = updates.instructions.trim()
    agent.instructionsVersion = (agent.instructionsVersion ?? 1) + 1
    agent.instructionsUpdatedBy = actor.id
  }
  if (updates.modelOverride !== undefined) agent.modelOverride = updates.modelOverride.trim()
  if (updates.status !== undefined) agent.status = updates.status
  agent.updatedBy = actor.id
  await agent.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'agent.updated',
    entityType: 'agent',
    entityId: key,
    summary: `Updated agent ${agent.name}`,
    metadata: { fields: Object.keys(updates) },
  })
  return agent.toObject()
}
