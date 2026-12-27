import { CompensationRate, CompensationReport, EmployeeWorkRecord, SupportCase, User } from '../models'
import { SUPPORT_PRIORITIES } from '../core/states'
import { ConflictError, ConfigError, NotFoundError, ValidationError } from '../core/errors'
import { audit } from './audit'
import { notifyUser } from './notifications'

export async function listRates() {
  return CompensationRate.find({}).sort({ effectiveAt: -1 }).lean()
}

export async function getActiveRate() {
  return CompensationRate.findOne({ status: 'active' }).sort({ effectiveAt: -1 }).lean() as Promise<any | null>
}

export async function createRate(
  actor: { id: string; name: string },
  input: {
    name: string
    currency?: string
    rules: { priority: string; amountMinor: number }[]
    reopenPenaltyMinor?: number
    notes?: string
  },
) {
  if (!input.name?.trim()) throw new ValidationError('Rate name is required')
  const rules = (input.rules ?? []).map((r) => {
    if (!SUPPORT_PRIORITIES.includes(r.priority as any)) throw new ValidationError(`Unknown priority: ${r.priority}`)
    if (!Number.isInteger(r.amountMinor) || r.amountMinor < 0) throw new ValidationError('Rule amounts must be non-negative integers in minor units')
    return { priority: r.priority, amountMinor: r.amountMinor }
  })
  if (rules.length === 0) throw new ValidationError('Add at least one priority rule')
  const reopenPenaltyMinor = input.reopenPenaltyMinor ?? 0
  if (!Number.isInteger(reopenPenaltyMinor) || reopenPenaltyMinor < 0) throw new ValidationError('Reopen penalty must be a non-negative integer')
  const currency = (input.currency ?? 'USD').toUpperCase()
  await CompensationRate.updateMany({ status: 'active' }, { $set: { status: 'archived' } })
  const rate = await CompensationRate.create({
    name: input.name.trim(),
    currency,
    rules,
    reopenPenaltyMinor,
    status: 'active',
    approvedBy: actor.name,
    approvedAt: new Date(),
    effectiveAt: new Date(),
    notes: input.notes ?? '',
  })
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'compensation.rate.created',
    entityType: 'compensation_rate',
    entityId: String(rate._id),
    summary: `New active compensation rate "${rate.name}" (${currency})`,
    metadata: { rules, reopenPenaltyMinor },
  })
  return rate.toObject()
}

export async function generateCompensationReport(
  actor: { id?: string | null; name: string; type?: 'agent' | 'user' },
  input: { periodStart: string | Date; periodEnd: string | Date },
) {
  const periodStart = new Date(input.periodStart)
  const periodEnd = new Date(input.periodEnd)
  if (Number.isNaN(periodStart.getTime()) || Number.isNaN(periodEnd.getTime())) throw new ValidationError('Period dates are invalid')
  if (periodEnd <= periodStart) throw new ValidationError('Period end must be after period start')
  const rate = await getActiveRate()
  if (!rate) throw new ConfigError('No active compensation rate is configured')

  const cases = await SupportCase.find({
    status: { $in: ['resolved', 'closed'] },
    resolvedAt: { $gte: periodStart, $lte: periodEnd },
    resolvedBy: { $ne: null },
  }).lean()

  const byEmployee = new Map<string, any[]>()
  for (const c of cases as any[]) {
    const empId = String(c.resolvedBy)
    if (!byEmployee.has(empId)) byEmployee.set(empId, [])
    byEmployee.get(empId)!.push(c)
  }

  const results: any[] = []
  for (const [employeeId, employeeCases] of byEmployee) {
    const employee: any = await User.findById(employeeId).lean()
    if (!employee || employee.role === 'ceo') continue
    const lines = employeeCases.map((c) => {
      const rule = rate.rules.find((r: any) => r.priority === c.priority)
      let amountMinor = rule?.amountMinor ?? 0
      let reason = `Resolved ${c.priority} priority case`
      if ((c.reopenedCount ?? 0) > 0) {
        amountMinor = Math.max(0, amountMinor - (rate.reopenPenaltyMinor ?? 0))
        reason += ` (reopened ${c.reopenedCount}x, penalty applied)`
      }
      return { caseId: c._id, caseNumber: c.caseNumber, title: c.title, priority: c.priority, amountMinor, reason, resolvedAt: c.resolvedAt }
    })
    const totalMinor = lines.reduce((sum, l) => sum + l.amountMinor, 0)
    const existing = await CompensationReport.findOne({ employeeId, periodStart, periodEnd })
    if (existing && existing.status !== 'draft') continue
    let report: any
    if (existing) {
      existing.lines = lines
      existing.totalMinor = totalMinor
      existing.currency = rate.currency
      existing.rateId = rate._id
      existing.rateSnapshot = { name: rate.name, rules: rate.rules, reopenPenaltyMinor: rate.reopenPenaltyMinor }
      existing.employeeName = employee.name
      await existing.save()
      report = existing.toObject()
    } else {
      report = await CompensationReport.create({
        periodStart,
        periodEnd,
        employeeId,
        employeeName: employee.name,
        lines,
        totalMinor,
        currency: rate.currency,
        status: 'draft',
        calculatedBy: 'central_manager',
        rateId: rate._id,
        rateSnapshot: { name: rate.name, rules: rate.rules, reopenPenaltyMinor: rate.reopenPenaltyMinor },
      })
      report = report.toObject()
    }
    results.push(report)
    await notifyUser(employeeId, {
      type: 'compensation_draft',
      priority: 'normal',
      title: 'A compensation report draft is ready for review',
      body: `Period ${periodStart.toISOString().slice(0, 10)} – ${periodEnd.toISOString().slice(0, 10)}: ${lines.length} resolved case(s). Awaiting CEO approval.`,
      link: '/employee/compensation',
      entity: { type: 'compensation_report', id: String(report._id) },
    })
  }
  await audit({
    actorType: actor.type ?? 'agent',
    actorId: actor.id ?? null,
    actorName: actor.name,
    action: 'compensation.report.generated',
    entityType: 'compensation_report',
    summary: `Generated ${results.length} draft compensation report(s) for ${periodStart.toISOString().slice(0, 10)} – ${periodEnd.toISOString().slice(0, 10)}`,
    metadata: { periodStart, periodEnd, reports: results.length },
  })
  return { reports: results, rateName: rate.name, currency: rate.currency }
}

export async function listCompensationReports(filter: { employeeId?: string; status?: string } = {}) {
  const query: Record<string, unknown> = {}
  if (filter.employeeId) query.employeeId = filter.employeeId
  if (filter.status) query.status = filter.status
  return CompensationReport.find(query).sort({ periodEnd: -1, createdAt: -1 }).limit(100).lean()
}

export async function decideCompensationReport(
  actor: { id: string; name: string },
  id: string,
  input: { decision: 'approved' | 'rejected'; note?: string },
) {
  if (!['approved', 'rejected'].includes(input.decision)) throw new ValidationError('Decision must be approved or rejected')
  const report = await CompensationReport.findById(id)
  if (!report) throw new NotFoundError('Compensation report not found')
  if (report.status !== 'draft') throw new ConflictError('This report has already been decided')
  report.status = input.decision
  report.approvedBy = actor.name
  report.approvedAt = new Date()
  report.decisionNote = input.note ?? ''
  await report.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: `compensation.report.${input.decision}`,
    entityType: 'compensation_report',
    entityId: id,
    summary: `${input.decision} compensation report for ${report.employeeName}`,
    metadata: { note: input.note ?? '', totalMinor: report.totalMinor },
  })
  await notifyUser(String(report.employeeId), {
    type: 'compensation_decision',
    priority: 'normal',
    title: `Compensation report ${input.decision}`,
    body: `${report.periodStart.toISOString().slice(0, 10)} – ${report.periodEnd.toISOString().slice(0, 10)}${input.note ? `: ${input.note}` : ''}`,
    link: '/employee/compensation',
    entity: { type: 'compensation_report', id: String(report._id) },
  })
  return report.toObject()
}

export async function employeePerformance(employeeId: string) {
  const [assigned, resolved, closed, reopened] = await Promise.all([
    SupportCase.countDocuments({ assignedTo: employeeId }),
    SupportCase.countDocuments({ resolvedBy: employeeId, status: { $in: ['resolved', 'closed'] } }),
    SupportCase.countDocuments({ assignedTo: employeeId, status: { $in: ['resolved', 'closed'] } }),
    SupportCase.countDocuments({ resolvedBy: employeeId, reopenedCount: { $gt: 0 } }),
  ])
  const resolvedCases = await SupportCase.find({ resolvedBy: employeeId, status: { $in: ['resolved', 'closed'] } })
    .select('createdAt resolvedAt lastProgressAt priority reopenedCount')
    .lean()
  const durations = (resolvedCases as any[])
    .map((c) => (new Date(c.resolvedAt).getTime() - new Date(c.createdAt).getTime()) / 3_600_000)
    .filter((h) => Number.isFinite(h) && h >= 0)
  const avgResolutionHours = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null
  const notes = await EmployeeWorkRecord.countDocuments({ employeeId, type: 'case_note' })
  const recentWork = await EmployeeWorkRecord.find({ employeeId }).sort({ createdAt: -1 }).limit(20).lean()
  return { assigned, resolved, closed, reopened, avgResolutionHours, notes, recentWork }
}
