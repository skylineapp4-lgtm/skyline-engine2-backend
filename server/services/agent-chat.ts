import { z } from 'zod'
import { AgentMessage, AgentRun, AgentTask } from '../models'
import { ConfigError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors'
import { can } from '../core/permissions'
import { aiChat, isAiConfigured } from '../integrations/ai'
import { getAgentByKey, resolveModel, runAgent } from './agents'
import { audit } from './audit'
import { buildCeoSnapshotText } from './dashboard'
import { enqueue } from './jobs'
import { ManagerBriefSchema, formatManagerSnapshot, buildManagerSnapshot } from './manager'
import { getActivePolicyText, getBusinessKnowledge } from './knowledge'
import { runProspecting } from './prospects'
import { notifyCeo } from './notifications'
import type { AuthContext } from './auth'

const AGENT_KEYS = ['central_manager', 'personal_assistant', 'prospecting', 'conversation', 'sales', 'order_preparation']
const TASK_TYPES = ['custom', 'prospecting.run', 'support.triage', 'manager.brief'] as const

function requireCeo(ctx: AuthContext) {
  if (ctx.kind !== 'ceo') throw new ForbiddenError('Only the CEO can communicate with AI agents directly')
}

export async function listAgentChat(agentKey: string, ctx: AuthContext) {
  requireCeo(ctx)
  if (!AGENT_KEYS.includes(agentKey)) throw new NotFoundError('Unknown agent')
  return AgentMessage.find({ agentKey, userId: ctx.userId }).sort({ createdAt: 1 }).limit(200).lean()
}

export async function sendAgentChat(ctx: AuthContext, agentKey: string, message: string) {
  requireCeo(ctx)
  if (!can(ctx.permissions, 'agents.chat')) throw new ForbiddenError()
  if (!AGENT_KEYS.includes(agentKey)) throw new NotFoundError('Unknown agent')
  const text = (message ?? '').trim()
  if (!text) throw new ValidationError('Message cannot be empty')
  if (text.length > 4000) throw new ValidationError('Message is too long')
  const agent = await getAgentByKey(agentKey)

  const userMessage = await AgentMessage.create({ agentKey, userId: ctx.userId, direction: 'user', content: text })
  if (!isAiConfigured()) throw new ConfigError('AI gateway is not configured; your message was saved but no reply was generated')
  const model = resolveModel(agent)
  if (!model) throw new ConfigError(`No model is configured for ${agent.name} (${agent.modelEnvVar})`)

  const snapshot = await buildCeoSnapshotText()
  const startedAt = Date.now()

  if (agentKey === 'central_manager') {
    const result = await runAgent({
      agentKey,
      taskType: 'agent.chat',
      system: 'You are answering the CEO directly in the Skyline AI dashboard. Use the live snapshot as the only source of operational facts and the Manager brief schema for your reply.',
      user: [`CEO message: ${text}`, '', 'Live snapshot:', await buildCeoSnapshotText(), '', 'Respond as the Central AI Manager using the required JSON schema: provide a concise summary that answers the CEO, priorities, risks, recommendations and whether CEO attention is required.'].join('\n'),
      schema: ManagerBriefSchema,
      trigger: 'ceo_chat',
      userId: ctx.userId,
      inputSummary: text.slice(0, 200),
    })
    const b = result.data
    const reply = [
      b.summary,
      b.priorities.length ? `\nPriorities:\n${b.priorities.map((p) => `- ${p.title}${p.detail ? `: ${p.detail}` : ''}${p.owner ? ` (${p.owner})` : ''}`).join('\n')}` : '',
      b.risks.length ? `\nRisks:\n${b.risks.map((r) => `- [${r.severity}] ${r.title}${r.detail ? `: ${r.detail}` : ''}`).join('\n')}` : '',
      b.recommendations.length ? `\nRecommendations:\n${b.recommendations.map((r) => `- ${r}`).join('\n')}` : '',
    ].join('\n').trim()
    const agentMessage = await AgentMessage.create({ agentKey, userId: ctx.userId, direction: 'agent', content: reply, runId: result.runId, model: result.model })
    return { userMessage: userMessage.toObject(), agentMessage: agentMessage.toObject() }
  }

  if (agentKey === 'personal_assistant') {
    const AssistantSchema = z.object({
      reply: z.string().default(''),
      suggestedActions: z.array(z.object({ label: z.string().default(''), link: z.string().default('') })).default([]),
      dataGaps: z.array(z.string()).default([]),
    })
    const result = await runAgent({
      agentKey,
      taskType: 'agent.chat',
      system: 'You are the CEO\'s Personal AI Assistant in the Skyline AI dashboard. Answer using only the provided snapshot.',
      user: [`CEO message: ${text}`, '', 'Snapshot visible to the CEO:', snapshot, '', 'Respond using the Personal AI Assistant JSON schema.'].join('\n'),
      schema: AssistantSchema,
      trigger: 'ceo_chat',
      userId: ctx.userId,
      inputSummary: text.slice(0, 200),
    })
    const reply = [result.data.reply, result.data.dataGaps.length ? `\nNot available in your data: ${result.data.dataGaps.join('; ')}` : ''].join('').trim()
    const agentMessage = await AgentMessage.create({ agentKey, userId: ctx.userId, direction: 'agent', content: reply, runId: result.runId, model: result.model })
    return { userMessage: userMessage.toObject(), agentMessage: { ...agentMessage.toObject(), suggestedActions: result.data.suggestedActions } }
  }

  // Specialist agents answer conversationally with their own scope and the live snapshot.
  const system = [
    `You are ${agent.name} (${agent.role}) at Skyline AI.`,
    agent.description,
    '',
    'You are answering the CEO directly in the dashboard. Reply in concise plain text (no JSON, no markdown headings).',
    'Base operational facts only on the snapshot below and on your role description. If something is outside your authority or data, say so plainly and name who or where can handle it.',
    'You cannot take actions from chat beyond your allowed tools; never claim an action was completed unless the snapshot shows it.',
    '',
    'Live snapshot:',
    snapshot,
    '',
    'Active policies:',
    await getActivePolicyText(),
    ...(await getBusinessKnowledge()).slice(0, 8),
  ].join('\n')
  const run = await AgentRun.create({ agentKey, taskType: 'agent.chat', trigger: 'ceo_chat', status: 'running', model, userId: ctx.userId, inputSummary: text.slice(0, 200) })
  try {
    const reply = await aiChat({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: text },
      ],
      temperature: 0.3,
      maxTokens: 900,
      timeoutMs: 40_000,
    })
    await AgentRun.updateOne({ _id: run._id }, { $set: { status: 'succeeded', output: { chat: true }, usage: reply.usage, durationMs: Date.now() - startedAt } })
    const agentMessage = await AgentMessage.create({ agentKey, userId: ctx.userId, direction: 'agent', content: reply.content.trim(), runId: run._id, model: reply.model })
    return { userMessage: userMessage.toObject(), agentMessage: agentMessage.toObject() }
  } catch (err) {
    await AgentRun.updateOne({ _id: run._id }, { $set: { status: 'failed', error: (err as Error).message.slice(0, 1000), durationMs: Date.now() - startedAt } })
    throw err
  }
}

export async function createAgentTask(
  ctx: AuthContext,
  input: { agentKey: string; type: string; title: string; description?: string; priority?: string },
) {
  requireCeo(ctx)
  if (!can(ctx.permissions, 'tasks.manage')) throw new ForbiddenError()
  if (!AGENT_KEYS.includes(input.agentKey)) throw new ValidationError('Unknown agent')
  if (!TASK_TYPES.includes((input.type ?? '') as any)) throw new ValidationError(`Task type must be one of: ${TASK_TYPES.join(', ')}`)
  if (!input.title?.trim()) throw new ValidationError('Task title is required')
  const task = await AgentTask.create({
    agentKey: input.agentKey,
    title: input.title.trim().slice(0, 200),
    description: (input.description ?? '').slice(0, 4000),
    type: input.type,
    status: 'queued',
    priority: ['low', 'normal', 'high', 'urgent'].includes(input.priority ?? '') ? input.priority : 'normal',
    createdBy: ctx.user.name,
  })
  await enqueue('agent.task.run', { idempotencyKey: `agent.task:${task._id}`, payload: { taskId: String(task._id) } })
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.name, action: 'agent.task.created', entityType: 'agent_task', entityId: String(task._id), summary: `Assigned ${input.type} task to ${input.agentKey}: ${task.title}` })
  return task.toObject()
}

export async function listAgentTasks() {
  return AgentTask.find({}).sort({ createdAt: -1 }).limit(100).lean()
}

export async function listAgentRuns(agentKey?: string) {
  const query = agentKey ? { agentKey } : {}
  return AgentRun.find(query).sort({ createdAt: -1 }).limit(80).lean()
}

export async function runAgentTaskJob(payload: { taskId: string }): Promise<{ status: string }> {
  const task: any = await AgentTask.findById(payload.taskId)
  if (!task) return { status: 'missing_task' }
  if (['completed', 'failed', 'cancelled'].includes(task.status)) return { status: 'terminal' }
  task.status = 'in_progress'
  await task.save()
  try {
    let result: any
    if (task.type === 'prospecting.run') {
      result = await runProspecting({ trigger: 'manager', limit: 10 })
      await task.updateOne({ $set: { status: 'completed', completedAt: new Date(), result: { created: result.created, readyForOutreach: result.readyForOutreach, duplicates: result.duplicates, rejected: result.rejected.length, runId: result.runId } } })
    } else if (task.type === 'support.triage') {
      const { runSupportTriage } = await import('./manager')
      result = await runSupportTriage('Central AI Manager')
      await task.updateOne({ $set: { status: 'completed', completedAt: new Date(), result } })
    } else if (task.type === 'manager.brief') {
      const { runManagerBrief } = await import('./manager')
      result = await runManagerBrief({ trigger: 'manager' })
      await task.updateOne({ $set: { status: 'completed', completedAt: new Date(), result: result.brief } })
    } else {
      // Free-form instructions: the agent responds with an advisory plan and (if it holds the authority) a suggested next step. It takes no actions on its own.
      const agent = await getAgentByKey(task.agentKey)
      if (!isAiConfigured()) throw new ConfigError('AI gateway is not configured')
      const model = resolveModel(agent)
      if (!model) throw new ConfigError(`No model configured for ${agent.name}`)
      const reply = await aiChat({
        model,
        messages: [
          {
            role: 'system',
            content: `You are ${agent.name} (${agent.role}) at Skyline AI. The CEO assigned you a task: "${task.title}". Respond with a short, concrete plan and the answer you can give within your authority. If the task requires actions only a human workflow can perform (changing prices, approving quotes, contacting customers directly), say which dashboard path the CEO should use. Plain text, under 180 words.`,
          },
          {
            role: 'user',
            content: `Task description: ${task.description || task.title}\n\nLive snapshot:\n${await buildCeoSnapshotText()}`,
          },
        ],
        temperature: 0.2,
        maxTokens: 500,
        timeoutMs: 40_000,
      })
      await task.updateOne({ $set: { status: 'completed', completedAt: new Date(), result: { advisory: true, reply: reply.content.trim() } } })
    }
    const finished = await AgentTask.findById(task._id).lean()
    return { status: finished?.status ?? 'completed' }
  } catch (err) {
    task.status = 'failed'
    task.error = (err as Error).message.slice(0, 1000)
    await task.save()
    await notifyCeo({ type: 'agent_task_failed', priority: 'important', title: `Agent task failed: ${task.title}`, body: task.error, link: '/ceo/agents', dedupeKey: `agent-task-failed:${task._id}` })
    throw err
  }
}

export { formatManagerSnapshot, buildManagerSnapshot }
