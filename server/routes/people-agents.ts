import { Hono } from 'hono'
import { z } from 'zod'
import { EmployeeWorkRecord } from '../models'
import { ALL_PERMISSION_KEYS, PERMISSIONS, ROLE_DEFAULTS } from '../core/permissions'
import { NotFoundError, ValidationError } from '../core/errors'
import { ok, param, parseBody, requireCeo, requirePermission, type AppEnv } from '../http'
import { audit } from '../services/audit'
import {
  createEmployee,
  getEmployee,
  getEmployeeHistory,
  listEmployees,
  listRoles,
  resetEmployeePassword,
  revokeEmployeeSessions,
  setEmployeeStatus,
  updateEmployee,
  updateRolePermissions,
} from '../services/employees'
import {
  createRate,
  decideCompensationReport,
  employeePerformance,
  generateCompensationReport,
  listCompensationReports,
  listRates,
} from '../services/compensation'
import {
  getAgentByKey,
  listAgentsWithHealth,
  updateAgent,
  agentHealth,
} from '../services/agents'
import { createAgentTask, listAgentChat, listAgentRuns, listAgentTasks, sendAgentChat } from '../services/agent-chat'
import { runManagerBrief, runSupportTriage } from '../services/manager'
import { addMemory, createPolicyVersion, listMemory, listPolicies, rollbackPolicy, supersedeMemory } from '../services/knowledge'
import { setSetting } from '../services/settings'

export const peopleRoutes = new Hono<AppEnv>()

// ------------------------------- Employees --------------------------------

peopleRoutes.get('/employees', requirePermission('employees.read'), async (c) => ok(c, { employees: await listEmployees() }))

peopleRoutes.post('/employees', requireCeo, requirePermission('employees.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      name: z.string().min(1),
      email: z.string().min(3),
      role: z.string().min(1),
      permissions: z.array(z.string()).optional(),
      temporaryPassword: z.string().optional(),
    }),
  )
  const actor = c.get('auth')
  const result = await createEmployee({ id: actor.userId, name: actor.user.name }, body)
  return ok(c, result, 201)
})

peopleRoutes.get('/employees/:id', requirePermission('employees.read'), async (c) => {
  const id = param(c, 'id')
  const employee = await getEmployee(id)
  const [performance, history, reports] = await Promise.all([
    employeePerformance(id),
    getEmployeeHistory(id, 40),
    listCompensationReports({ employeeId: id }),
  ])
  return ok(c, { employee, performance, history, compensationReports: reports })
})

peopleRoutes.patch('/employees/:id', requireCeo, requirePermission('employees.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({ name: z.string().optional(), role: z.string().optional(), permissions: z.array(z.string()).optional() }),
  )
  const actor = c.get('auth')
  return ok(c, { employee: await updateEmployee({ id: actor.userId, name: actor.user.name }, param(c, 'id'), body) })
})

for (const action of ['suspend', 'reactivate', 'deactivate'] as const) {
  peopleRoutes.post(`/employees/:id/${action}`, requireCeo, requirePermission('employees.manage'), async (c) => {
    const actor = c.get('auth')
    const status = action === 'suspend' ? 'suspended' : action === 'deactivate' ? 'deactivated' : 'active'
    return ok(c, { employee: await setEmployeeStatus({ id: actor.userId, name: actor.user.name }, param(c, 'id'), status) })
  })
}

peopleRoutes.post('/employees/:id/reset-password', requireCeo, requirePermission('employees.manage'), async (c) => {
  const actor = c.get('auth')
  return ok(c, await resetEmployeePassword({ id: actor.userId, name: actor.user.name }, param(c, 'id')))
})

peopleRoutes.post('/employees/:id/revoke-sessions', requireCeo, requirePermission('employees.manage'), async (c) => {
  const actor = c.get('auth')
  await revokeEmployeeSessions({ id: actor.userId, name: actor.user.name }, param(c, 'id'))
  return ok(c, { revoked: true })
})

peopleRoutes.get('/employees/:id/history', requirePermission('employees.read'), async (c) => {
  const id = param(c, 'id')
  const [history, performance] = await Promise.all([getEmployeeHistory(id, 100), employeePerformance(id)])
  return ok(c, { history, performance })
})

peopleRoutes.get('/roles', requirePermission('employees.read'), async (c) =>
  ok(c, { roles: await listRoles(), permissions: PERMISSIONS, roleDefaults: ROLE_DEFAULTS }),
)

peopleRoutes.patch('/roles/:key', requireCeo, requirePermission('roles.manage'), async (c) => {
  const body = await parseBody(c, z.object({ permissions: z.array(z.string()) }))
  const actor = c.get('auth')
  return ok(c, await updateRolePermissions({ id: actor.userId, name: actor.user.name }, param(c, 'key'), body.permissions))
})

peopleRoutes.get('/permissions', async (c) => ok(c, { permissions: PERMISSIONS, keys: ALL_PERMISSION_KEYS }))

// ------------------------------ Compensation --------------------------------

peopleRoutes.get('/compensation/rates', requirePermission('compensation.read'), async (c) => ok(c, { rates: await listRates() }))

peopleRoutes.post('/compensation/rates', requireCeo, requirePermission('compensation.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      name: z.string().min(1),
      currency: z.string().optional(),
      rules: z.array(z.object({ priority: z.string(), amountMinor: z.number() })),
      reopenPenaltyMinor: z.number().optional(),
      notes: z.string().optional(),
    }),
  )
  const actor = c.get('auth')
  return ok(c, { rate: await createRate({ id: actor.userId, name: actor.user.name }, body) }, 201)
})

peopleRoutes.get('/compensation/reports', requirePermission('compensation.read'), async (c) => {
  const auth = c.get('auth')
  const filter: { employeeId?: string; status?: string } = {}
  if (auth.kind !== 'ceo') filter.employeeId = auth.userId
  if (c.req.query('status')) filter.status = c.req.query('status')!
  return ok(c, { reports: await listCompensationReports(filter) })
})

peopleRoutes.post('/compensation/reports/generate', requireCeo, requirePermission('compensation.manage'), async (c) => {
  const body = await parseBody(c, z.object({ periodStart: z.string(), periodEnd: z.string() }))
  const actor = c.get('auth')
  return ok(c, await generateCompensationReport({ id: actor.userId, name: actor.user.name, type: 'user' }, body))
})

peopleRoutes.post('/compensation/reports/:id/approve', requireCeo, requirePermission('compensation.manage'), async (c) => {
  const body = await parseBody(c, z.object({ note: z.string().optional() }))
  const actor = c.get('auth')
  return ok(c, { report: await decideCompensationReport({ id: actor.userId, name: actor.user.name }, param(c, 'id'), { decision: 'approved', note: body.note }) })
})

peopleRoutes.post('/compensation/reports/:id/reject', requireCeo, requirePermission('compensation.manage'), async (c) => {
  const body = await parseBody(c, z.object({ note: z.string().min(1) }))
  const actor = c.get('auth')
  return ok(c, { report: await decideCompensationReport({ id: actor.userId, name: actor.user.name }, param(c, 'id'), { decision: 'rejected', note: body.note }) })
})

peopleRoutes.get('/employee/performance', requirePermission('memory.read'), async (c) => {
  const auth = c.get('auth')
  return ok(c, await employeePerformance(auth.userId))
})

// --------------------------------- Agents ----------------------------------

peopleRoutes.get('/agents', requirePermission('agents.read'), async (c) => ok(c, { agents: await listAgentsWithHealth() }))

peopleRoutes.get('/agents/:key', requirePermission('agents.read'), async (c) => {
  const key = param(c, 'key')
  const agent: any = await getAgentByKey(key)
  const health = agentHealth(agent)
  const runs = await listAgentRuns(key)
  return ok(c, { agent: { ...agent, model: health.model, health }, runs: runs.slice(0, 15) })
})

peopleRoutes.patch('/agents/:key', requireCeo, requirePermission('agents.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({ instructions: z.string().optional(), modelOverride: z.string().optional(), status: z.enum(['active', 'paused']).optional() }),
  )
  const actor = c.get('auth')
  const updated = await updateAgent(param(c, 'key'), body, { id: actor.userId, name: actor.user.name })
  return ok(c, { agent: updated })
})

peopleRoutes.post('/agents/:key/pause', requireCeo, requirePermission('agents.manage'), async (c) => {
  const actor = c.get('auth')
  const updated = await updateAgent(param(c, 'key'), { status: 'paused' }, { id: actor.userId, name: actor.user.name })
  return ok(c, { agent: updated })
})

peopleRoutes.post('/agents/:key/resume', requireCeo, requirePermission('agents.manage'), async (c) => {
  const actor = c.get('auth')
  const updated = await updateAgent(param(c, 'key'), { status: 'active' }, { id: actor.userId, name: actor.user.name })
  return ok(c, { agent: updated })
})

peopleRoutes.get('/agents/:key/messages', requirePermission('agents.chat'), async (c) =>
  ok(c, { messages: await listAgentChat(param(c, 'key'), c.get('auth')) }),
)

peopleRoutes.post('/agents/:key/chat', requireCeo, requirePermission('agents.chat'), async (c) => {
  const body = await parseBody(c, z.object({ message: z.string().min(1) }))
  const result = await sendAgentChat(c.get('auth'), param(c, 'key'), body.message)
  return ok(c, result)
})

peopleRoutes.get('/agents/:key/runs', requirePermission('agents.read'), async (c) => ok(c, { runs: await listAgentRuns(param(c, 'key')) }))

peopleRoutes.get('/agent-runs', requirePermission('agents.read'), async (c) => ok(c, { runs: await listAgentRuns() }))

peopleRoutes.post('/agents/:key/tasks', requireCeo, requirePermission('tasks.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      type: z.string().min(1),
      title: z.string().min(1),
      description: z.string().optional(),
      priority: z.string().optional(),
    }),
  )
  const task = await createAgentTask(c.get('auth'), { agentKey: param(c, 'key'), ...body })
  return ok(c, { task }, 201)
})

peopleRoutes.get('/agent-tasks', requirePermission('agents.read'), async (c) => ok(c, { tasks: await listAgentTasks() }))

peopleRoutes.post('/system/ai/pause', requireCeo, requirePermission('agents.manage'), async (c) => {
  const actor = c.get('auth')
  await setSetting('aiOperationsPaused', true, actor.user.name)
  await audit({ actorType: 'user', actorId: actor.userId, actorName: actor.user.name, action: 'system.ai.paused', summary: 'AI operations paused' })
  return ok(c, { aiOperationsPaused: true })
})

peopleRoutes.post('/system/ai/resume', requireCeo, requirePermission('agents.manage'), async (c) => {
  const actor = c.get('auth')
  await setSetting('aiOperationsPaused', false, actor.user.name)
  await audit({ actorType: 'user', actorId: actor.userId, actorName: actor.user.name, action: 'system.ai.resumed', summary: 'AI operations resumed' })
  return ok(c, { aiOperationsPaused: false })
})

peopleRoutes.post('/manager/brief', requireCeo, requirePermission('agents.chat'), async (c) => {
  const auth = c.get('auth')
  const result = await runManagerBrief({ trigger: 'ceo', userId: auth.userId })
  return ok(c, result)
})

peopleRoutes.post('/manager/triage', requireCeo, requirePermission('tasks.manage'), async (c) => {
  const result = await runSupportTriage(c.get('auth').user.name)
  return ok(c, result)
})

peopleRoutes.get('/agents/:key/chat-state', requirePermission('agents.chat'), async (c) => {
  const key = param(c, 'key')
  const messages = await listAgentChat(key, c.get('auth'))
  return ok(c, { messages })
})

// --------------------------- Memory and policies ---------------------------

peopleRoutes.get('/memory', requirePermission('memory.read'), async (c) => {
  const auth = c.get('auth')
  const layer = c.req.query('layer') || undefined
  const type = c.req.query('type') || undefined
  if (auth.kind === 'ceo') return ok(c, { records: await listMemory({ layer, type }) })
  const records = await listMemory({ layer: 'business' }, 50)
  return ok(c, { records })
})

peopleRoutes.post('/memory', requireCeo, requirePermission('memory.manage'), async (c) => {
  const body = await parseBody(
    c,
    z.object({
      layer: z.enum(['agent', 'business', 'customer', 'prospect', 'order', 'support']),
      scopeId: z.string().nullable().optional(),
      type: z.enum(['verified_fact', 'source_observation', 'ai_interpretation', 'hypothesis', 'human_policy']),
      content: z.string().min(3),
      source: z.string().optional(),
    }),
  )
  const actor = c.get('auth')
  const record = await addMemory({ id: actor.userId, name: actor.user.name }, body)
  return ok(c, { record }, 201)
})

peopleRoutes.post('/memory/:id/supersede', requireCeo, requirePermission('memory.manage'), async (c) => {
  const body = await parseBody(c, z.object({ content: z.string().min(3), type: z.string().optional(), source: z.string().optional() }))
  const actor = c.get('auth')
  return ok(c, { record: await supersedeMemory({ id: actor.userId, name: actor.user.name }, param(c, 'id'), body) })
})

peopleRoutes.get('/policies', requirePermission('memory.read'), async (c) => {
  const auth = c.get('auth')
  return ok(c, { policies: await listPolicies(auth.kind === 'ceo' && c.req.query('all') === '1') })
})

peopleRoutes.post('/policies', requireCeo, requirePermission('memory.manage'), async (c) => {
  const body = await parseBody(c, z.object({ key: z.string().min(1), title: z.string().min(1), content: z.string().min(10) }))
  const actor = c.get('auth')
  return ok(c, { policy: await createPolicyVersion({ id: actor.userId, name: actor.user.name }, body) }, 201)
})

peopleRoutes.post('/policies/:key/rollback', requireCeo, requirePermission('memory.manage'), async (c) => {
  const body = await parseBody(c, z.object({ version: z.number().int().positive() }))
  const actor = c.get('auth')
  return ok(c, { policy: await rollbackPolicy({ id: actor.userId, name: actor.user.name }, param(c, 'key'), body.version) })
})

export { EmployeeWorkRecord, NotFoundError, ValidationError }
