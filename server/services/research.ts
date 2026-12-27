import { z } from 'zod'
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import {
  Conversation,
  Customer,
  Deal,
  Delivery,
  JobRecord,
  Order,
  Payment,
  PaymentAttempt,
  Prospect,
  Report,
  ResearchJob,
  SupportCase,
} from '../models'
import { getMode } from '../config/env'
import { sha256Hex } from '../core/crypto'
import { ConflictError, ConfigError, NotFoundError, ValidationError, JobRetryError } from '../core/errors'
import { evaluateReportArtifact, evaluateResearchOutput, isPdfBuffer, type ResearchCompany } from '../core/quality'
import {
  downloadReportArtifact,
  engine3Config,
  engine4Config,
  engineStart,
  engineStatus,
  extractReportArtifact,
  isEngine3Configured,
  isEngine4Configured,
} from '../integrations/engines'
import { isAiConfigured } from '../integrations/ai'
import { formatMoney } from '../../lib/money'
import { agentHealth, getAgentByKey, runAgent } from './agents'
import { audit, systemAudit } from './audit'
import { emitEvent } from './events'
import { enqueue, reviveJobByIdempotencyKey } from './jobs'
import { getActivePolicyText, getBusinessKnowledge, recordAgentObservation } from './knowledge'
import { notifyCeo } from './notifications'
import { deliverOutboundEmail, isSuppressed } from './outbound'
import { createSupportCase } from './support'
import type { EmailAttachment } from '../integrations/email'

const POLL_INTERVAL_MS = 30_000
const MAX_POLL_ROUNDS = 240
const MAX_INLINE_BYTES = 10 * 1024 * 1024

async function enqueueOrRevive(type: string, idempotencyKey: string, payload: Record<string, any>) {
  const existing = await JobRecord.findOne({ idempotencyKey }).lean()
  if (existing) {
    const revived = await reviveJobByIdempotencyKey(idempotencyKey)
    return revived ?? existing
  }
  return enqueue(type, { idempotencyKey, payload })
}

// ---------------------------------------------------------------------------
// PDF helpers (sample reports are generated inside Skyline)
// ---------------------------------------------------------------------------

function pdfSafe(s: string | null | undefined): string {
  return String(s ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00a0/g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, '?')
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const test = current ? `${current} ${word}` : word
    if (font.widthOfTextAtSize(test, size) <= maxWidth) {
      current = test
    } else {
      if (current) lines.push(current)
      current = word
    }
  }
  if (current) lines.push(current)
  return lines
}

async function buildSamplePdf(input: { customerName: string; companies: ResearchCompany[] }): Promise<{ bytes: Buffer; fileName: string }> {
  const pdf = await PDFDocument.create()
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const width = 595.28
  const height = 841.89
  const margin = 50
  const maxWidth = width - margin * 2
  const ink = rgb(0.06, 0.11, 0.18)
  const blue = rgb(0.12, 0.31, 0.85)
  const grey = rgb(0.38, 0.44, 0.52)
  const generatedAt = new Date()
  const dateLabel = generatedAt.toISOString().slice(0, 10)

  const pages: any[] = []
  let page = pdf.addPage([width, height])
  pages.push(page)
  let y = height - margin

  const ensureSpace = (needed: number) => {
    if (y - needed < margin + 30) {
      page = pdf.addPage([width, height])
      pages.push(page)
      y = height - margin
    }
  }
  const draw = (text: string, opts: { size?: number; font?: PDFFont; color?: any; indent?: number; lineGap?: number } = {}) => {
    const size = opts.size ?? 10
    const font = opts.font ?? helvetica
    const color = opts.color ?? ink
    const lines = wrapText(pdfSafe(text), font, size, maxWidth - (opts.indent ?? 0))
    for (const line of lines) {
      ensureSpace(size * 1.4)
      page.drawText(line, { x: margin + (opts.indent ?? 0), y, size, font, color })
      y -= size * 1.45
    }
    y -= opts.lineGap ?? 2
  }

  // Cover
  y -= 24
  draw('SKYLINE AI', { size: 11, font: bold, color: blue })
  y -= 20
  draw('Complimentary Sample Report', { size: 26, font: bold })
  draw(`${input.companies.length} companies researched from public sources`, { size: 12, color: grey })
  y -= 10
  page.drawLine({ start: { x: margin, y }, end: { x: width - margin, y }, thickness: 1, color: rgb(0.85, 0.88, 0.92) })
  y -= 26
  draw('Prepared for', { size: 9, color: grey })
  draw(input.customerName, { size: 13, font: bold })
  draw(`Date: ${dateLabel}`, { size: 9.5, color: grey })
  y -= 14
  draw(
    'This sample report was compiled exclusively from publicly available sources retrieved on the date above. Each profile lists the sources used. No confidential, private or inferred personal data is included.',
    { size: 9, color: grey },
  )
  draw(
    'Full Skyline AI reports cover the agreed number of companies with expanded evidence, structured comparison and quality validation.',
    { size: 9, color: grey },
  )

  // Company profiles
  page = pdf.addPage([width, height])
  pages.push(page)
  y = height - margin
  draw('Sample company profiles', { size: 18, font: bold })
  y -= 8

  input.companies.forEach((company, index) => {
    ensureSpace(120)
    draw(`${index + 1}. ${company.name}`, { size: 12.5, font: bold })
    if (company.website) draw(company.website, { size: 9.5, color: blue })
    const meta = [company.industry, company.location].filter(Boolean).join(' | ')
    if (meta) draw(meta, { size: 9, color: grey })
    if (company.description) draw(company.description, { size: 9.5 })
    const sources = (company.sources ?? []).slice(0, 3)
    if (sources.length) {
      draw(`Sources: ${sources.join('  ')}`, { size: 8, color: grey })
    }
    y -= 10
  })

  pages.forEach((p, i) => {
    p.drawText(`Skyline AI | Sample report | Page ${i + 1} of ${pages.length}`, {
      x: margin,
      y: 28,
      size: 8,
      font: helvetica,
      color: grey,
    })
  })

  const bytes = Buffer.from(await pdf.save())
  const slug = input.customerName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'customer'
  return { bytes, fileName: `Skyline-AI-Sample-${slug}.pdf` }
}

// ---------------------------------------------------------------------------
// Free sample (10 companies, once per customer)
// ---------------------------------------------------------------------------

export async function requestSample(input: {
  customer: any
  conversation?: any | null
  triggeredBy: string
  requirements?: { industries?: string[]; geographies?: string[] } | null
  fallbackReply?: string
}): Promise<{ handled: boolean; status: string; reason?: string; reportId?: string; deliveryId?: string }> {
  const customerId = String(input.customer._id)
  const customer: any = await Customer.findById(customerId).lean()
  if (!customer) throw new NotFoundError('Customer not found')
  if (customer.sampleUsed) return { handled: false, status: 'ineligible', reason: 'sample_already_used' }
  if (await isSuppressed(customer.email)) return { handled: false, status: 'ineligible', reason: 'recipient_suppressed' }

  const industries = (input.requirements?.industries ?? []).map((i) => i.trim()).filter(Boolean)
  let companies: any[] = []
  if (industries.length > 0) {
    companies = await Prospect.find({
      qualificationStatus: { $in: ['qualified', 'ready_for_conversation', 'contacted', 'responded'] },
      industry: { $in: industries.map((i) => new RegExp(i.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')) },
    })
      .sort({ qualificationScore: -1, createdAt: -1 })
      .limit(10)
      .lean()
  }
  if (companies.length < 10) {
    companies = await Prospect.find({
      qualificationStatus: { $in: ['qualified', 'ready_for_conversation', 'contacted', 'responded'] },
    })
      .sort({ qualificationScore: -1, createdAt: -1 })
      .limit(10)
      .lean()
  }
  if (companies.length < 10) return { handled: false, status: 'ineligible', reason: 'not_enough_companies' }

  const mapped: ResearchCompany[] = companies.map((p: any) => ({
    name: p.companyName,
    website: p.website,
    industry: p.industry ?? null,
    location: [p.city, p.country].filter(Boolean).join(', ') || null,
    description: p.description ?? null,
    sources: (p.sourceUrls ?? []).slice(0, 2),
  }))
  const { bytes, fileName } = await buildSamplePdf({ customerName: customer.name, companies: mapped })
  const quality = evaluateReportArtifact({ bytes, sizeBytes: bytes.length, sample: true })
  if (!quality.passed) return { handled: false, status: 'failed', reason: `Sample PDF failed quality checks: ${quality.issues.join(', ')}` }

  const report = await Report.create({
    customerId: customer._id,
    type: 'sample',
    status: 'quality_passed',
    artifact: { bytes, sizeBytes: bytes.length, sha256: sha256Hex(bytes), mimeType: 'application/pdf', fileName },
    quality: { ...quality, sampleCompanies: mapped.map((c) => c.name) },
    generatedAt: new Date(),
    provider: 'skyline-native',
  })

  // Link the delivery to a conversation so the email appears in the thread.
  let conversation: any = input.conversation
  if (!conversation) {
    conversation = await Conversation.findOne({ customerId: customer._id }).sort({ lastMessageAt: -1 })
  }
  if (!conversation) {
    conversation = await Conversation.create({
      customerId: customer._id,
      subject: 'Sample report request',
      participantEmail: customer.email,
      participantName: customer.contactName ?? customer.name,
      status: 'open',
      createdBy: 'sample_service',
    })
  }

  const delivery = await Delivery.create({
    reportId: report._id,
    customerId: customer._id,
    type: 'sample',
    to: customer.email,
    subject: 'Your complimentary Skyline AI sample report',
    status: 'queued',
    triggeredBy: input.triggeredBy,
  })

  const cover =
    input.fallbackReply?.trim() ||
    `Thank you for your interest in Skyline AI. Attached is your complimentary sample report covering 10 real companies, compiled from public sources with every source listed.\n\nIf you would like a full report for your own target list, just reply with the industries, locations and number of companies you need.`
  const body = [
    `Hello ${customer.contactName || customer.name},`,
    '',
    cover,
    '',
    'Skyline AI Team',
  ].join('\n')

  const { sendOutboundMessage } = await import('./conversations')
  const sent = await sendOutboundMessage({
    conversation,
    subject: 'Your complimentary Skyline AI sample report',
    bodyText: body,
    purpose: 'sample_confirmation',
    agentKey: 'conversation',
    attachments: [{ filename: fileName, content: bytes, contentType: 'application/pdf' }],
    skipStatusUpdate: true,
  })

  delivery.status =
    sent.status === 'sent' ? 'sent' : sent.status === 'blocked_test_mode' ? 'blocked_test_mode' : sent.status === 'suppressed' ? 'suppressed' : 'failed'
  delivery.providerMessageId = sent.message?.providerMessageId ?? null
  delivery.error = sent.reason ?? null
  delivery.attempts = 1
  delivery.sentAt = sent.status === 'sent' ? new Date() : null
  await delivery.save()

  if (sent.status === 'sent') {
    await Customer.updateOne({ _id: customer._id }, { $set: { sampleUsed: true, sampleUsedAt: new Date() } })
    await audit({ actorType: 'agent', actorName: 'Conversation Agent', action: 'sample.sent', entityType: 'customer', entityId: customerId, summary: `10-company sample report sent to ${customer.email}` })
    return { handled: true, status: 'sent', reportId: String(report._id), deliveryId: String(delivery._id) }
  }
  await audit({ actorType: 'system', actorName: 'sample_service', action: 'sample.not_sent', entityType: 'customer', entityId: customerId, summary: `Sample report not sent: ${sent.status}${sent.reason ? ` (${sent.reason})` : ''}` })
  if (sent.status === 'failed') {
    await notifyCeo({
      type: 'email_failed',
      priority: 'important',
      title: 'Sample report email failed',
      body: `Sending the sample report to ${customer.email} failed: ${sent.reason ?? 'unknown error'}`,
      link: `/ceo/customers`,
      dedupeKey: `sample-failed:${delivery._id}`,
    })
  }
  return { handled: sent.status !== 'suppressed', status: sent.status, reason: sent.reason, reportId: String(report._id), deliveryId: String(delivery._id) }
}

// ---------------------------------------------------------------------------
// Order preparation: research brief → Engine 3 → quality gate → Engine 4
// ---------------------------------------------------------------------------

const OrderBriefSchema = z.object({
  ok: z.boolean().default(true),
  brief: z
    .object({
      title: z.string().default(''),
      companyCount: z.number().default(0),
      industries: z.array(z.string()).default([]),
      geographies: z.array(z.string()).default([]),
      targetProfile: z.string().default(''),
      scopeSummary: z.string().default(''),
      exclusions: z.array(z.string()).default([]),
      assumptions: z.array(z.string()).default([]),
      reportTitle: z.string().default(''),
      reportAudience: z.string().default(''),
      brandName: z.string().default('Skyline AI'),
    })
    .optional(),
  qualityIssues: z.array(z.string()).default([]),
  recommendEscalation: z.boolean().default(false),
  escalationReason: z.string().nullable().optional(),
})

export function mapResearchCompanies(output: any): ResearchCompany[] {
  const raw = Array.isArray(output)
    ? output
    : Array.isArray(output?.companies)
      ? output.companies
      : Array.isArray(output?.results)
        ? output.results
        : Array.isArray(output?.data?.companies)
          ? output.data.companies
          : Array.isArray(output?.data)
            ? output.data
            : []
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return raw.map((c: any) => {
    const sources = c.sources ?? c.sourceUrls ?? c.source_urls ?? c.citations ?? c.links ?? c.urls ?? []
    const sourceList: string[] = (Array.isArray(sources) ? sources : [])
      .map((s: any) => (typeof s === 'string' ? s : str(s?.url ?? s?.link ?? s?.href)))
      .filter((s: string | null): s is string => !!s)
    return {
      name: str(c.name ?? c.companyName ?? c.company_name ?? c.company) ?? '',
      website: str(c.website ?? c.url ?? c.domain ?? c.websiteUrl ?? c.website_url),
      industry: str(c.industry ?? c.sector),
      location: str(c.location ?? [c.city, c.country ?? c.region].filter(Boolean).join(', ')),
      description: str(c.description ?? c.summary ?? c.overview),
      sources: sourceList,
    } as ResearchCompany
  })
}

async function requireOrderPipelineConfig(): Promise<void> {
  if (!isAiConfigured()) throw new ConfigError('AI gateway is not configured')
  const agent = await getAgentByKey('order_preparation')
  const health = agentHealth(agent)
  if (!health.ready) throw new ConfigError(`Order Preparation Agent is not ready: ${health.reasons.join('; ')}`)
  if (!isEngine3Configured()) throw new ConfigError('Engine 3 (research) is not configured')
  if (!isEngine4Configured()) throw new ConfigError('Engine 4 (report) is not configured')
}

export async function startOrderPreparation(orderId: string): Promise<{ status: string }> {
  const order: any = await Order.findById(orderId)
  if (!order) throw new NotFoundError('Order not found')

  const existingJob = await ResearchJob.findOne({ orderId: order._id })
  if (existingJob?.engine3JobId && ['submitted', 'running'].includes(existingJob.status)) {
    await enqueue('research.poll', {
      idempotencyKey: `research.poll:${existingJob._id}:r${Date.now()}`,
      payload: { researchJobId: String(existingJob._id), round: 1 },
      runAt: new Date(Date.now() + POLL_INTERVAL_MS),
    })
    return { status: 'already_started' }
  }

  if (order.status === 'research_completed' || order.status === 'report_ready' || order.status === 'delivered') {
    if (order.status === 'research_completed') {
      await enqueueOrRevive('report.generate', `report.generate:${order._id}`, { orderId: String(order._id) })
    }
    return { status: 'already_started' }
  }
  if (!order.paymentId) throw new ConflictError('Order has no verified payment; preparation is blocked')
  const paid = await Payment.exists({ _id: order.paymentId, status: 'verified' })
  if (!paid) throw new ConflictError('Order payment is not verified; preparation is blocked')

  if (order.status === 'paid' || order.status === 'in_preparation') {
    // allowed: paid starts fresh; in_preparation (from a CEO retry) restarts if no live engine job.
  } else if (order.status !== 'needs_review') {
    throw new ConflictError(`Order status "${order.status}" cannot be prepared`)
  }
  if (getMode() === 'test') {
    await Order.updateOne(
      { _id: order._id, status: { $in: ['paid', 'needs_review'] } },
      {
        $set: { reviewReason: 'Test mode: automatic order preparation is disabled' },
        $push: { timeline: { status: order.status, at: new Date(), note: 'Test mode: order preparation skipped' } },
      },
    )
    await systemAudit('order.preparation.skipped_test_mode', `Order ${order.orderNumber}: preparation skipped because SKYLINE_MODE=test`, 'order', String(order._id))
    return { status: 'skipped_test_mode' }
  }

  await requireOrderPipelineConfig()

  const customer: any = await Customer.findById(order.customerId).lean()
  const briefResult = await runAgent({
    agentKey: 'order_preparation',
    taskType: 'order.prepare.brief',
    system: 'You prepare the exact research brief for a paid Skyline AI order. Never change the purchased quantity or price. Return JSON only.',
    user: [
      `Order: ${order.orderNumber}`,
      `Package: ${order.packageSnapshot.name}`,
      `Purchased companies: ${order.packageSnapshot.companyCount} (this exact number must be used)`,
      `Price paid: ${formatMoney(order.packageSnapshot.amountMinor, order.packageSnapshot.currency)}`,
      `Customer: ${customer?.name ?? 'unknown'}`,
      `Requirements: industries=${(order.requirements.industries ?? []).join('; ') || 'not specified'}; geographies=${(order.requirements.geographies ?? []).join('; ') || 'not specified'}; target profile=${order.requirements.targetProfile || 'not specified'}; scope=${order.requirements.scope || 'not specified'}; notes=${order.requirements.notes || 'none'}`,
      '',
      'Active policies:',
      await getActivePolicyText(),
      ...(await getBusinessKnowledge()).slice(0, 10),
      '',
      'Build the Engine 3 research brief and the Engine 4 report brief. Return JSON.',
    ].join('\n'),
    schema: OrderBriefSchema,
    relatedType: 'order',
    relatedId: String(order._id),
  })
  const rawBrief = briefResult.data.brief ?? {
    title: `${order.packageSnapshot.name}`,
    companyCount: order.packageSnapshot.companyCount,
    industries: [],
    geographies: [],
    targetProfile: '',
    scopeSummary: '',
    exclusions: [],
    assumptions: [],
    reportTitle: order.packageSnapshot.name,
    reportAudience: '',
    brandName: 'Skyline AI',
  }
  const companyCount = order.packageSnapshot.companyCount
  const brief = {
    ...rawBrief,
    companyCount,
    industries: Array.isArray(rawBrief.industries) && rawBrief.industries.length ? rawBrief.industries : order.requirements.industries ?? [],
    geographies: Array.isArray(rawBrief.geographies) && rawBrief.geographies.length ? rawBrief.geographies : order.requirements.geographies ?? [],
    targetProfile: rawBrief.targetProfile || order.requirements.targetProfile || '',
    scopeSummary: rawBrief.scopeSummary || order.requirements.scope || '',
    reportTitle: rawBrief.reportTitle || order.packageSnapshot.name,
    brandName: 'Skyline AI',
  }

  const moved = await Order.findOneAndUpdate(
    { _id: order._id, status: { $in: ['paid', 'needs_review', 'in_preparation'] } },
    {
      $set: { status: 'in_preparation', reviewReason: null, delayReason: null },
      $push: { timeline: { status: 'in_preparation', at: new Date(), note: 'Paid order entered preparation' } },
    },
    { returnDocument: 'after' },
  )
  if (!moved) {
    const current = await Order.findById(order._id).lean() as any
    if (current && ['research_completed', 'report_ready', 'delivered'].includes(current.status)) return { status: 'already_started' }
    throw new JobRetryError('Order status changed concurrently', true)
  }

  const enginePayload = {
    type: 'market_research',
    orderReference: order.orderNumber,
    companyCount,
    industries: brief.industries,
    geographies: brief.geographies,
    targetProfile: brief.targetProfile,
    scopeSummary: brief.scopeSummary,
    exclusions: brief.exclusions,
    assumptions: brief.assumptions,
    reportTitle: brief.reportTitle,
    language: 'en',
  }

  const researchJob =
    existingJob && ['queued', 'failed', 'needs_review'].includes(existingJob.status)
      ? existingJob
      : new ResearchJob({ orderId: order._id })
  researchJob.status = 'queued'
  researchJob.engine3JobId = null
  researchJob.request = { ...enginePayload, brief }
  researchJob.attempts = (researchJob.attempts ?? 0) + 1
  researchJob.error = null
  researchJob.validation = null
  researchJob.pollCount = 0
  await researchJob.save()

  let started: { jobId: string }
  try {
    started = await engineStart(engine3Config(), enginePayload)
  } catch (err) {
    researchJob.status = 'queued'
    researchJob.error = (err as Error).message.slice(0, 1000)
    await researchJob.save()
    throw err
  }
  researchJob.engine3JobId = started.jobId
  researchJob.status = 'submitted'
  researchJob.submittedAt = new Date()
  await researchJob.save()
  await Order.updateOne({ _id: order._id }, { $set: { researchJobId: researchJob._id } })

  await emitEvent({
    type: 'order.research_started',
    entityType: 'research_job',
    entityId: String(researchJob._id),
    payload: { orderId: String(order._id), researchJobId: String(researchJob._id), engineJobId: started.jobId },
    idempotencyKey: `research.started:${researchJob._id}:${researchJob.attempts}`,
  })
  await audit({
    actorType: 'agent',
    actorName: 'Order Preparation Agent',
    action: 'research.started',
    entityType: 'research_job',
    entityId: String(researchJob._id),
    summary: `Engine 3 job ${started.jobId} started for ${order.orderNumber} (${companyCount} companies)`,
  })
  await enqueue('research.poll', {
    idempotencyKey: `research.poll:${researchJob._id}:${researchJob.attempts}:1`,
    payload: { researchJobId: String(researchJob._id), round: 1 },
    runAt: new Date(Date.now() + POLL_INTERVAL_MS),
  })
  return { status: 'submitted' }
}

async function failResearch(researchJob: any, order: any, reason: string) {
  researchJob.status = 'failed'
  researchJob.error = reason.slice(0, 1000)
  await researchJob.save()
  if (order) {
    await order.constructor.updateOne(
      { _id: order._id, status: { $in: ['paid', 'in_preparation', 'needs_review'] } },
      {
        $set: { status: 'needs_review', reviewReason: reason.slice(0, 500), delayReason: reason.slice(0, 500) },
        $push: { timeline: { status: 'needs_review', at: new Date(), note: reason.slice(0, 300) } },
      },
    )
    const existingCase = await SupportCase.exists({
      orderId: order._id,
      category: { $in: ['research_failure', 'research_quality_issue'] },
      status: { $nin: ['resolved', 'closed'] },
    })
    if (!existingCase) {
      await createSupportCase({
        category: 'research_failure',
        priority: 'high',
        title: `Research failed for order ${order.orderNumber}`,
        description: `Engine 3 research did not complete successfully.\n\nReason: ${reason}\n\nOrder ${order.orderNumber} is marked needs_review and no report was generated. Investigate, then ask the CEO to retry preparation from the order page.`,
        customerId: String(order.customerId),
        orderId: String(order._id),
        source: 'order_preparation_agent',
        autoAssign: true,
        dedupeKey: `research-failure:${order._id}:${researchJob.attempts}`,
      })
    }
    await notifyCeo({
      type: 'research_failed',
      priority: 'important',
      title: `Research failed for ${order.orderNumber}`,
      body: `${reason}. The order needs review; a support case has been opened.`,
      link: `/ceo/orders/${order._id}`,
      entity: { type: 'order', id: String(order._id) },
      dedupeKey: `research-failed:${order._id}:${researchJob.attempts}`,
    })
  }
  await audit({ actorType: 'agent', actorName: 'Order Preparation Agent', action: 'research.failed', entityType: 'research_job', entityId: String(researchJob._id), summary: reason.slice(0, 300) })
}

export async function pollResearchJob(payload: { researchJobId: string; round: number }): Promise<{ status: string }> {
  const researchJob: any = await ResearchJob.findById(payload.researchJobId)
  if (!researchJob) return { status: 'missing_job' }
  if (['completed', 'failed', 'needs_review'].includes(researchJob.status)) return { status: 'terminal' }
  const order: any = await Order.findById(researchJob.orderId)
  if (!isEngine3Configured()) throw new ConfigError('Engine 3 (research) is not configured')

  const state = await engineStatus(engine3Config(), researchJob.engine3JobId)
  researchJob.lastCheckedAt = new Date()
  researchJob.pollCount = (researchJob.pollCount ?? 0) + 1

  if (state.status === 'queued' || state.status === 'running') {
    if (payload.round >= MAX_POLL_ROUNDS) {
      await failResearch(researchJob, order, 'Research engine did not finish within the polling window')
      return { status: 'timeout' }
    }
    researchJob.status = 'running'
    await researchJob.save()
    await enqueue('research.poll', {
      idempotencyKey: `research.poll:${researchJob._id}:${researchJob.attempts}:${payload.round + 1}`,
      payload: { researchJobId: String(researchJob._id), round: payload.round + 1 },
      runAt: new Date(Date.now() + POLL_INTERVAL_MS),
    })
    return { status: 'polling' }
  }

  if (state.status === 'failed') {
    await failResearch(researchJob, order, `Engine 3 reported failure: ${state.error ?? state.rawStatus}`)
    return { status: 'failed' }
  }

  // Completed: validate quality before any report work.
  const companies = mapResearchCompanies(state.output)
  const validation = evaluateResearchOutput({ companies }, { companyCount: researchJob.request?.companyCount ?? order?.packageSnapshot?.companyCount ?? 1 })
  researchJob.result = { companies, meta: { rawStatus: state.rawStatus } }
  researchJob.validation = validation
  researchJob.completedAt = new Date()

  if (!validation.passed) {
    researchJob.status = 'needs_review'
    researchJob.error = `Research quality validation failed: ${validation.issues.join(', ')}`
    await researchJob.save()
    if (order) {
      const reason = `Research returned ${companies.length} companies; expected ${researchJob.request?.companyCount}. Issues: ${validation.issues.join(', ')}`
      await Order.updateOne(
        { _id: order._id, status: { $in: ['paid', 'in_preparation', 'needs_review'] } },
        {
          $set: { status: 'needs_review', reviewReason: reason.slice(0, 500), delayReason: reason.slice(0, 500) },
          $push: { timeline: { status: 'needs_review', at: new Date(), note: 'Research quality gate failed' } },
        },
      )
      const existingCase = await SupportCase.exists({ orderId: order._id, category: 'research_quality_issue', status: { $nin: ['resolved', 'closed'] } })
      if (!existingCase) {
        await createSupportCase({
          category: 'research_quality_issue',
          priority: 'high',
          title: `Research quality check failed for order ${order.orderNumber}`,
          description: `The research output did not pass the automatic quality gate and no report was generated.\n\n${reason}\n\nChecks:\n${validation.checks.map((c) => `- ${c.id}: ${c.passed ? 'pass' : 'FAIL'} (${c.detail})`).join('\n')}`,
          customerId: String(order.customerId),
          orderId: String(order._id),
          source: 'order_preparation_agent',
          autoAssign: true,
          dedupeKey: `research-quality:${order._id}:${researchJob.attempts}`,
        })
      }
      await notifyCeo({
        type: 'research_quality_failed',
        priority: 'important',
        title: `Research quality gate failed for ${order.orderNumber}`,
        body: `${reason}. No report was generated; a support case has been opened.`,
        link: `/ceo/orders/${order._id}`,
        entity: { type: 'order', id: String(order._id) },
        dedupeKey: `research-quality:${order._id}:${researchJob.attempts}`,
      })
    }
    return { status: 'quality_failed' }
  }

  researchJob.status = 'completed'
  researchJob.error = null
  await researchJob.save()
  await recordAgentObservation({
    layer: 'order',
    scopeId: String(researchJob.orderId),
    content: `Research completed for ${order?.orderNumber}: ${companies.length} companies validated against the purchased count.`,
    source: 'Engine 3 quality gate',
    type: 'source_observation',
  })
  await Order.updateOne(
    { _id: researchJob.orderId, status: 'in_preparation' },
    {
      $set: { status: 'research_completed' },
      $push: { timeline: { status: 'research_completed', at: new Date(), note: `Research validated (${companies.length} companies)` } },
    },
  )
  await emitEvent({
    type: 'research.completed',
    entityType: 'research_job',
    entityId: String(researchJob._id),
    payload: { researchJobId: String(researchJob._id), orderId: String(researchJob.orderId), companyCount: companies.length },
    idempotencyKey: `research.completed:${researchJob._id}`,
  })
  await audit({ actorType: 'agent', actorName: 'Order Preparation Agent', action: 'research.completed', entityType: 'research_job', entityId: String(researchJob._id), summary: `Research completed and validated (${companies.length} companies)` })
  await enqueueOrRevive('report.generate', `report.generate:${researchJob.orderId}`, { orderId: String(researchJob.orderId) })
  return { status: 'completed' }
}

// ---------------------------------------------------------------------------
// Engine 4 report generation + artifact quality gate
// ---------------------------------------------------------------------------

export async function generateReportJob(payload: { orderId: string }): Promise<{ status: string }> {
  const order: any = await Order.findById(payload.orderId)
  if (!order) return { status: 'missing_order' }
  if (getMode() === 'test') return { status: 'skipped_test_mode' }
  if (!isEngine4Configured()) throw new ConfigError('Engine 4 (report) is not configured')
  const researchJob: any = await ResearchJob.findOne({ orderId: order._id }).lean()
  if (!researchJob || researchJob.status !== 'completed') {
    throw new JobRetryError('Research is not completed for this order', false)
  }
  let report: any = await Report.findOne({ orderId: order._id, type: 'order' })
  if (report && report.status === 'quality_passed') return { status: 'already_generated' }
  if (report && report.engine4ReportId && report.status === 'generating') {
    await enqueue('report.poll', {
      idempotencyKey: `report.poll:${report._id}:r${Date.now()}`,
      payload: { reportId: String(report._id), round: 1 },
      runAt: new Date(Date.now() + POLL_INTERVAL_MS),
    })
    return { status: 'already_generating' }
  }

  const customer: any = await Customer.findById(order.customerId).lean()
  const brief = researchJob.request?.brief ?? {}
  const companies = researchJob.result?.companies ?? []
  if (!Array.isArray(companies) || companies.length === 0) {
    throw new JobRetryError('Research output contains no companies', false)
  }
  const enginePayload = {
    type: 'report',
    format: 'pdf',
    orderReference: order.orderNumber,
    title: brief.reportTitle || order.packageSnapshot.name,
    companyCount: order.packageSnapshot.companyCount,
    companies,
    requirements: order.requirements,
    audience: brief.reportAudience || '',
    scopeSummary: brief.scopeSummary || order.requirements.scope || '',
    branding: { companyName: 'Skyline AI', whiteLabel: true },
    customer: { name: customer?.name ?? '' },
    language: 'en',
  }

  if (!report) {
    report = new Report({ orderId: order._id, customerId: order.customerId, type: 'order', researchJobId: researchJob._id, status: 'generating' })
  }
  report.status = 'generating'
  report.attempts = (report.attempts ?? 0) + 1
  report.error = null
  report.pollCount = 0
  await report.save()

  let started: { jobId: string }
  try {
    started = await engineStart(engine4Config(), enginePayload)
  } catch (err) {
    report.error = (err as Error).message.slice(0, 1000)
    await report.save()
    throw err
  }
  report.engine4ReportId = started.jobId
  await report.save()
  await Order.updateOne({ _id: order._id }, { $set: { reportId: report._id } })
  await audit({ actorType: 'agent', actorName: 'Order Preparation Agent', action: 'report.generation_started', entityType: 'report', entityId: String(report._id), summary: `Engine 4 report ${started.jobId} requested for ${order.orderNumber}` })
  await enqueue('report.poll', {
    idempotencyKey: `report.poll:${report._id}:${report.attempts}:1`,
    payload: { reportId: String(report._id), round: 1 },
    runAt: new Date(Date.now() + POLL_INTERVAL_MS),
  })
  return { status: 'submitted' }
}

async function failReport(report: any, order: any, reason: string, quality?: unknown) {
  report.status = 'quality_failed'
  report.error = reason.slice(0, 1000)
  if (quality) report.quality = quality
  await report.save()
  if (order) {
    await Order.updateOne(
      { _id: order._id, status: { $in: ['research_completed', 'needs_review', 'report_ready'] } },
      {
        $set: { status: 'needs_review', reviewReason: reason.slice(0, 500), delayReason: reason.slice(0, 500) },
        $push: { timeline: { status: 'needs_review', at: new Date(), note: 'Report generation or quality check failed' } },
      },
    )
    const existingCase = await SupportCase.exists({ orderId: order._id, category: 'report_issue', status: { $nin: ['resolved', 'closed'] } })
    if (!existingCase) {
      await createSupportCase({
        category: 'report_issue',
        priority: 'high',
        title: `Report generation failed for order ${order.orderNumber}`,
        description: `The report could not be generated or failed the quality gate. No report was delivered.\n\nReason: ${reason}`,
        customerId: String(order.customerId),
        orderId: String(order._id),
        reportId: report._id ? String(report._id) : null,
        source: 'order_preparation_agent',
        autoAssign: true,
        dedupeKey: `report-failure:${order._id}:${report.attempts}`,
      })
    }
    await notifyCeo({
      type: 'report_failed',
      priority: 'important',
      title: `Report failed for ${order.orderNumber}`,
      body: `${reason}. The order needs review; a support case has been opened.`,
      link: `/ceo/orders/${order._id}`,
      entity: { type: 'order', id: String(order._id) },
      dedupeKey: `report-failed:${order._id}:${report.attempts}`,
    })
  }
  await audit({ actorType: 'agent', actorName: 'Order Preparation Agent', action: 'report.failed', entityType: 'report', entityId: String(report._id), summary: reason.slice(0, 300) })
}

export async function pollReportJob(payload: { reportId: string; round: number }): Promise<{ status: string }> {
  const report: any = await Report.findById(payload.reportId)
  if (!report) return { status: 'missing_report' }
  if (['quality_passed', 'quality_failed'].includes(report.status)) return { status: 'terminal' }
  if (!isEngine4Configured()) throw new ConfigError('Engine 4 (report) is not configured')
  const order: any = await Order.findById(report.orderId)

  const state = await engineStatus(engine4Config(), report.engine4ReportId)
  report.pollCount = (report.pollCount ?? 0) + 1
  if (state.status === 'queued' || state.status === 'running') {
    if (payload.round >= MAX_POLL_ROUNDS) {
      await failReport(report, order, 'Report engine did not finish within the polling window')
      return { status: 'timeout' }
    }
    report.status = 'generating'
    await report.save()
    await enqueue('report.poll', {
      idempotencyKey: `report.poll:${report._id}:${report.attempts}:${payload.round + 1}`,
      payload: { reportId: String(report._id), round: payload.round + 1 },
      runAt: new Date(Date.now() + POLL_INTERVAL_MS),
    })
    return { status: 'polling' }
  }
  if (state.status === 'failed') {
    await failReport(report, order, `Engine 4 reported failure: ${state.error ?? state.rawStatus}`)
    return { status: 'failed' }
  }

  const artifact = extractReportArtifact(state.output)
  let bytes: Buffer | null = null
  if (artifact.base64) {
    try {
      const cleaned = artifact.base64.replace(/^data:application\/pdf;base64,/i, '').replace(/\s+/g, '')
      bytes = Buffer.from(cleaned, 'base64')
      if (bytes.length === 0) bytes = null
    } catch {
      bytes = null
    }
  }
  if (!bytes && artifact.url) {
    // Network failures here throw and the job retries; the artifact is re-fetched.
    bytes = await downloadReportArtifact(artifact.url)
  }

  const quality = evaluateReportArtifact({ bytes, url: artifact.url })
  const checks = [...quality.checks]
  if (bytes) checks.push({ id: 'sha256', passed: true, detail: sha256Hex(bytes) })
  if (!bytes && !artifact.url) checks.push({ id: 'artifact_reference', passed: false, detail: 'Engine 4 returned no artifact URL or bytes' })
  const passed = quality.passed && (!!bytes || !!artifact.url)

  if (!passed) {
    await failReport(report, order, `Report quality check failed: ${quality.issues.join(', ') || 'missing artifact'}`, { ...quality, checks })
    return { status: 'quality_failed' }
  }

  report.status = 'quality_passed'
  report.generatedAt = new Date()
  report.error = null
  report.quality = { ...quality, checks }
  report.artifact = {
    url: artifact.url ?? null,
    bytes: bytes && bytes.length <= MAX_INLINE_BYTES ? bytes : null,
    sizeBytes: bytes?.length ?? null,
    sha256: bytes ? sha256Hex(bytes) : null,
    mimeType: 'application/pdf',
    fileName: artifact.fileName || `Skyline-AI-Report-${order?.orderNumber ?? 'order'}.pdf`,
  }
  await report.save()
  if (bytes && !isPdfBuffer(bytes)) {
    await failReport(report, order, 'Downloaded artifact is not a valid PDF', report.quality)
    return { status: 'quality_failed' }
  }
  if (order) {
    await Order.updateOne(
      { _id: order._id, status: { $in: ['research_completed', 'needs_review'] } },
      {
        $set: { status: 'report_ready', reviewReason: null, delayReason: null },
        $push: { timeline: { status: 'report_ready', at: new Date(), note: 'Report generated and passed the quality gate' } },
      },
    )
  }
  await emitEvent({
    type: 'report.generated',
    entityType: 'report',
    entityId: String(report._id),
    payload: { reportId: String(report._id), orderId: String(report.orderId) },
    idempotencyKey: `report.generated:${report._id}`,
  })
  await emitEvent({
    type: 'report.quality_check_passed',
    entityType: 'report',
    entityId: String(report._id),
    payload: { reportId: String(report._id), orderId: String(report.orderId) },
    idempotencyKey: `report.quality.passed:${report._id}`,
  })
  await audit({ actorType: 'agent', actorName: 'Order Preparation Agent', action: 'report.quality_passed', entityType: 'report', entityId: String(report._id), summary: `Report ${report.artifact.fileName} passed quality checks (${report.artifact.sizeBytes ?? 'remote'} bytes)` })
  if (report.orderId) {
    await enqueueOrRevive('delivery.send', `delivery.send:${report.orderId}`, { orderId: String(report.orderId), resend: false })
  }
  return { status: 'quality_passed' }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export async function sendOrderDeliveryJob(payload: { orderId: string; resend?: boolean }): Promise<{ status: string }> {
  const order: any = await Order.findById(payload.orderId)
  if (!order) return { status: 'missing_order' }
  if (!['report_ready', 'delivered', 'needs_review'].includes(order.status)) return { status: 'not_ready' }

  if (getMode() === 'test') {
    let delivery = await Delivery.findOne({ orderId: order._id, type: 'report' }).sort({ createdAt: -1 })
    if (!delivery) {
      delivery = new Delivery({ orderId: order._id, customerId: order.customerId, type: 'report', to: '', subject: `Skyline AI report — ${order.orderNumber}`, triggeredBy: 'order_preparation' })
    }
    const customer: any = await Customer.findById(order.customerId).lean()
    delivery.to = customer?.email ?? delivery.to ?? 'unknown'
    delivery.status = 'blocked_test_mode'
    delivery.error = 'Test mode: report delivery is disabled'
    await delivery.save()
    await audit({ actorType: 'system', actorName: 'delivery', action: 'delivery.blocked_test_mode', entityType: 'order', entityId: String(order._id), summary: `Report delivery for ${order.orderNumber} blocked: SKYLINE_MODE=test` })
    await notifyCeo({
      type: 'delivery_blocked_test_mode',
      priority: 'normal',
      title: `Delivery blocked in test mode: ${order.orderNumber}`,
      body: 'The report passed quality checks but was not emailed because SKYLINE_MODE=test.',
      link: `/ceo/orders/${order._id}`,
      dedupeKey: `delivery-test-block:${order._id}`,
    })
    return { status: 'blocked_test_mode' }
  }

  if (!payload.resend) {
    const alreadySent = await Delivery.findOne({ orderId: order._id, type: 'report', status: 'sent' }).lean()
    if (alreadySent) {
      await Order.updateOne({ _id: order._id, status: 'report_ready' }, { $set: { status: 'delivered', deliveredAt: new Date() } })
      return { status: 'already_sent' }
    }
  }

  const report: any = await Report.findOne({ orderId: order._id, status: 'quality_passed' }).sort({ createdAt: -1 })
  if (!report) throw new JobRetryError('No quality-passed report is available to deliver', false)
  const customer: any = await Customer.findById(order.customerId).lean()
  if (!customer?.email) throw new JobRetryError('Customer has no email address for delivery', false)
  if (await isSuppressed(customer.email)) {
    await Delivery.create({ orderId: order._id, reportId: report._id, customerId: customer._id, type: 'report', to: customer.email, subject: `Skyline AI report — ${order.orderNumber}`, status: 'suppressed', error: 'recipient_suppressed', triggeredBy: payload.resend ? 'ceo_resend' : 'order_preparation' })
    await notifyCeo({ type: 'delivery_suppressed', priority: 'important', title: `Delivery suppressed for ${order.orderNumber}`, body: `${customer.email} is on the suppression list; the report was not sent.`, link: `/ceo/orders/${order._id}`, dedupeKey: `delivery-suppressed:${order._id}:${Date.now()}` })
    return { status: 'suppressed' }
  }

  let bytes: Buffer | null = report.artifact?.bytes ?? null
  if (!bytes && report.artifact?.url) {
    try {
      bytes = await downloadReportArtifact(report.artifact.url)
    } catch (err) {
      throw new JobRetryError(`Could not fetch the report artifact: ${(err as Error).message}`, true)
    }
  }
  if (!bytes || !isPdfBuffer(bytes)) throw new JobRetryError('Stored report artifact is missing or not a valid PDF', true)

  const fileName = report.artifact?.fileName || `Skyline-AI-Report-${order.orderNumber}.pdf`
  const subject = `Your Skyline AI report — ${order.orderNumber}`
  const delivery = await Delivery.create({
    orderId: order._id,
    reportId: report._id,
    customerId: customer._id,
    type: 'report',
    to: customer.email,
    subject,
    status: 'queued',
    triggeredBy: payload.resend ? 'ceo_resend' : 'order_preparation',
    attempts: 1,
  })

  let conversation: any = await Conversation.findOne({ customerId: customer._id }).sort({ lastMessageAt: -1 })
  if (!conversation) {
    conversation = await Conversation.create({
      customerId: customer._id,
      subject: `Order ${order.orderNumber}`,
      participantEmail: customer.email,
      participantName: customer.contactName ?? customer.name,
      status: 'open',
      createdBy: 'order_preparation',
    })
  }
  const body = [
    `Hello ${customer.contactName || customer.name},`,
    '',
    `Your Skyline AI research report for order ${order.orderNumber} is attached to this email as a PDF.`,
    '',
    `Package: ${order.packageSnapshot.name}`,
    `Companies covered: ${order.packageSnapshot.companyCount}`,
    `File: ${fileName}`,
    '',
    'Every company profile in the report is built from public sources, and the report passed our automated quality checks before delivery.',
    '',
    'If anything is unclear or you would like a follow-up on specific companies, simply reply to this email and our team will help.',
    '',
    'Skyline AI Team',
  ].join('\n')

  const { sendOutboundMessage } = await import('./conversations')
  const attachments: EmailAttachment[] = [{ filename: fileName, content: bytes, contentType: 'application/pdf' }]
  const sent = await sendOutboundMessage({
    conversation,
    subject,
    bodyText: body,
    purpose: 'report_delivery',
    agentKey: 'order_preparation',
    attachments,
    skipStatusUpdate: true,
  })

  delivery.status =
    sent.status === 'sent' ? 'sent' : sent.status === 'blocked_test_mode' ? 'blocked_test_mode' : sent.status === 'suppressed' ? 'suppressed' : 'failed'
  delivery.providerMessageId = sent.message?.providerMessageId ?? null
  delivery.error = sent.reason ?? null
  delivery.sentAt = sent.status === 'sent' ? new Date() : null
  await delivery.save()

  if (sent.status === 'sent') {
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: { $in: ['report_ready', 'needs_review'] } },
      {
        $set: { status: 'delivered', deliveredAt: new Date(), deliveryId: delivery._id, reviewReason: null },
        $push: { timeline: { status: 'delivered', at: new Date(), note: 'Report delivered by email' } },
      },
      { returnDocument: 'after' },
    )
    if (!updated && order.status === 'delivered') {
      await Order.updateOne({ _id: order._id }, { $set: { deliveryId: delivery._id } })
    }
    await emitEvent({
      type: 'delivery.sent',
      entityType: 'delivery',
      entityId: String(delivery._id),
      payload: { deliveryId: String(delivery._id), orderId: String(order._id), reportId: String(report._id) },
      idempotencyKey: `delivery.sent:${delivery._id}`,
    })
    await notifyCeo({
      type: 'order_delivered',
      priority: 'normal',
      title: `Order ${order.orderNumber} delivered`,
      body: `${order.packageSnapshot.name} sent to ${customer.email}${payload.resend ? ' (resent by CEO)' : ''}.`,
      link: `/ceo/orders/${order._id}`,
      entity: { type: 'order', id: String(order._id) },
      dedupeKey: `order-delivered:${delivery._id}`,
    })
    await audit({ actorType: 'agent', actorName: 'Order Preparation Agent', action: 'delivery.sent', entityType: 'delivery', entityId: String(delivery._id), summary: `Report ${fileName} delivered to ${customer.email} for ${order.orderNumber}` })
    if (!payload.resend) {
      const postFollowUp = await enqueue('followup.send', {
        idempotencyKey: `followup.post:${order._id}`,
        payload: { conversationId: String(conversation._id), kind: 'post_delivery', orderId: String(order._id) },
        runAt: new Date(Date.now() + 48 * 3600_000),
        maxAttempts: 2,
      })
      void postFollowUp
    }
    return { status: 'sent' }
  }

  if (sent.status === 'blocked_test_mode') return { status: 'blocked_test_mode' }
  throw new JobRetryError(`Report delivery failed: ${sent.reason ?? sent.status}`, true)
}

// ---------------------------------------------------------------------------
// CEO retry / resend + order detail
// ---------------------------------------------------------------------------

export async function retryOrderWorkflow(orderId: string, actor: { id: string; name: string }): Promise<{ action: string }> {
  const order: any = await Order.findById(orderId)
  if (!order) throw new NotFoundError('Order not found')
  if (['pending_payment', 'paid', 'cancelled'].includes(order.status) && order.status !== 'paid') {
    throw new ConflictError('Only paid orders in preparation can be retried')
  }
  const researchJob: any = await ResearchJob.findOne({ orderId: order._id })
  const report: any = await Report.findOne({ orderId: order._id, type: 'order' })
  let action = ''

  if (!researchJob || ['failed', 'needs_review', 'queued'].includes(researchJob.status) || !researchJob.engine3JobId) {
    if (researchJob) {
      await ResearchJob.updateOne(
        { _id: researchJob._id },
        { $set: { status: 'queued', engine3JobId: null, error: null, submittedAt: null, completedAt: null, validation: null } },
      )
    }
    if (order.status !== 'paid' && order.status !== 'in_preparation') {
      await Order.updateOne(
        { _id: order._id },
        {
          $set: { status: 'in_preparation', reviewReason: null, delayReason: null },
          $push: { timeline: { status: 'in_preparation', at: new Date(), note: `Preparation retried by ${actor.name}` } },
        },
      )
    }
    await enqueueOrRevive('order.prepare', `order.prepare:${order._id}`, { orderId: String(order._id) })
    action = 'restart_research'
  } else if (researchJob.status === 'submitted' || researchJob.status === 'running') {
    await enqueue('research.poll', {
      idempotencyKey: `research.poll:${researchJob._id}:manual:${Date.now()}`,
      payload: { researchJobId: String(researchJob._id), round: 1 },
    })
    action = 'resume_polling'
  } else if (researchJob.status === 'completed' && (!report || ['queued', 'generating', 'quality_failed'].includes(report.status))) {
    if (report) {
      await Report.updateOne(
        { _id: report._id },
        {
          $set: {
            status: 'queued',
            engine4ReportId: null,
            error: null,
            quality: null,
            pollCount: 0,
            artifact: { url: null, bytes: null, sizeBytes: null, sha256: null, mimeType: 'application/pdf', fileName: 'Skyline-report.pdf' },
          },
        },
      )
    }
    await Order.updateOne(
      { _id: order._id },
      {
        $set: { status: 'research_completed', reviewReason: null, delayReason: null },
        $push: { timeline: { status: 'research_completed', at: new Date(), note: `Report generation retried by ${actor.name}` } },
      },
    )
    await enqueueOrRevive('report.generate', `report.generate:${order._id}`, { orderId: String(order._id) })
    action = 'restart_report'
  } else if (report && report.status === 'quality_passed') {
    const resend = order.status === 'delivered'
    await enqueue('delivery.send', {
      idempotencyKey: `delivery.send:${order._id}:${resend ? 'resend' : 'retry'}:${Date.now()}`,
      payload: { orderId: String(order._id), resend },
    })
    action = resend ? 'resend_delivery' : 'retry_delivery'
  } else {
    throw new ConflictError('This order is already progressing; nothing to retry')
  }
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'order.retry', entityType: 'order', entityId: String(order._id), summary: `Retried order workflow: ${action}` })
  return { action }
}

export async function resendOrderDelivery(orderId: string, actor: { id: string; name: string }): Promise<{ action: string }> {
  const order: any = await Order.findById(orderId).lean()
  if (!order) throw new NotFoundError('Order not found')
  if (!['report_ready', 'delivered', 'needs_review'].includes(order.status)) throw new ConflictError('This order has no report ready to deliver')
  const report = await Report.findOne({ orderId: order._id, status: 'quality_passed' }).lean()
  if (!report) throw new ConflictError('No quality-passed report is available')
  await enqueue('delivery.send', {
    idempotencyKey: `delivery.send:${order._id}:resend:${Date.now()}`,
    payload: { orderId: String(order._id), resend: order.status === 'delivered' },
  })
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'delivery.resend', entityType: 'order', entityId: String(order._id), summary: 'Delivery re-queued by CEO' })
  return { action: 'queued' }
}

export async function getOrderDetail(orderId: string) {
  const order: any = await Order.findById(orderId).lean()
  if (!order) throw new NotFoundError('Order not found')
  const [customer, deal, researchJob, report, deliveries, payments, attempts, cases] = await Promise.all([
    Customer.findById(order.customerId).lean(),
    order.dealId ? Deal.findById(order.dealId).lean() : null,
    ResearchJob.findOne({ orderId: order._id }).lean(),
    Report.findOne({ orderId: order._id, type: 'order' }).select('-artifact.bytes').lean(),
    Delivery.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
    Payment.find({ orderId: order._id }).sort({ verifiedAt: -1 }).lean(),
    PaymentAttempt.find({ orderId: order._id }).sort({ initializedAt: -1 }).lean(),
    SupportCase.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
  ])
  return {
    ...order,
    id: String(order._id),
    customer,
    deal,
    researchJob: researchJob
      ? { ...researchJob, result: researchJob.result ? { companyCount: researchJob.result.companies?.length ?? 0, companies: (researchJob.result.companies ?? []).slice(0, 50) } : null }
      : null,
    report,
    deliveries,
    payments,
    attempts,
    cases,
  }
}

export { ValidationError, deliverOutboundEmail }
