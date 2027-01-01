import { z } from 'zod'
import { Conversation, Customer, Prospect } from '../models'
import { ConfigError, ConflictError, NotFoundError, ValidationError } from '../core/errors'
import {
  emailBelongsToCompany,
  normalizeEmail,
  normalizePhone,
  CONTACT_REQUIREMENT_FIELDS,
  contactReadiness,
  type ContactFields,
} from '../core/contacts'
import {
  inferMissingFields,
  isLikelyCompanyDomain,
  normalizeDomain,
  prospectDedupeKey,
  qualificationScore,
  sanitizeCandidate,
  verifyEvidenceGrounding,
  type EvidenceSource,
} from '../core/prospects'
import { fetchPageText, isSearxngConfigured, searxngSearch } from '../integrations/searxng'
import { isAiConfigured } from '../integrations/ai'
import { agentHealth, getAgentByKey, runAgent } from './agents'
import { audit } from './audit'
import { emitEvent } from './events'
import { getActivePolicyText } from './knowledge'
import { notifyCeo } from './notifications'
import { getSetting } from './settings'
import { isSuppressed } from './outbound'
import { emptyContactEnrichment, enrichCompanyContacts } from './prospect-contacts'

const ProspectExtractionSchema = z.object({
  companies: z
    .array(
      z.object({
        companyName: z.string().default(''),
        website: z.string().default(''),
        industry: z.string().nullable().optional(),
        city: z.string().nullable().optional(),
        country: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        fitReason: z.string().nullable().optional(),
        sourceUrls: z.array(z.string()).default([]),
        evidence: z.array(z.object({ sourceUrl: z.string(), snippet: z.string() })).default([]),
        missingFields: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  notes: z.string().default(''),
})

export interface TargetMarket {
  industries: string[]
  geographies: string[]
  profile: string
}

export function normalizeTarget(input: Partial<TargetMarket> | undefined | null): TargetMarket {
  const clean = (arr: unknown) =>
    Array.isArray(arr)
      ? arr.map((v) => String(v).trim()).filter(Boolean).slice(0, 12)
      : typeof arr === 'string'
        ? arr.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 12)
        : []
  return {
    industries: clean(input?.industries),
    geographies: clean(input?.geographies),
    profile: typeof input?.profile === 'string' ? input.profile.trim().slice(0, 600) : '',
  }
}

export function buildProspectingQueries(target: TargetMarket): string[] {
  const queries: string[] = []
  const industries = target.industries.length ? target.industries : ['']
  const geos = target.geographies.length ? target.geographies : ['']
  for (const industry of industries.slice(0, 3)) {
    for (const geo of geos.slice(0, 2)) {
      const variants = [
        [industry, 'companies', geo].filter(Boolean).join(' '),
        industry ? [industry, geo, 'contact'].filter(Boolean).join(' ') : '',
        industry ? [industry, 'company', geo, 'official website'].filter(Boolean).join(' ') : '',
      ]
      for (const variant of variants) {
        const query = variant.trim()
        if (query && !queries.includes(query)) queries.push(query)
        if (queries.length >= 8) break
      }
      if (queries.length >= 8) break
    }
    if (queries.length >= 8) break
  }
  if (queries.length === 0 && target.profile) queries.push(target.profile.slice(0, 120))
  return Array.from(new Set(queries)).slice(0, 8)
}

async function fetchSources(results: { title: string; url: string; content: string }[], limit = 10): Promise<EvidenceSource[]> {
  const sources: EvidenceSource[] = []
  const queue = [...results].slice(0, limit)
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift()
      if (!item) break
      try {
        const page = await fetchPageText(item.url, 6000)
        if (page.text && page.text.length > 80) sources.push({ url: item.url, text: page.text })
        else sources.push({ url: item.url, text: `${item.title}. ${item.content}`.slice(0, 2000) })
      } catch {
        // Search snippets still count as retrieved evidence for grounding checks.
        sources.push({ url: item.url, text: `${item.title}. ${item.content}`.slice(0, 2000) })
      }
    }
  })
  await Promise.all(workers)
  return sources
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

// Contact enrichment runs inside one worker job lease (5 minutes), so it is bounded.
const ENRICH_CONCURRENCY = 3
const MAX_AI_CONTACT_CALLS = 12
const RUN_DEADLINE_MS = 4 * 60_000

export interface ProspectingSummary {
  runId: string
  queries: string[]
  searchResults: number
  sourcesRetrieved: number
  candidatesExtracted: number
  created: number
  readyForOutreach: number
  qualifiedWithoutEmail: number
  qualifiedWithoutPhone: number
  qualifiedWithoutContactPerson: number
  withWhatsApp: number
  pagesCrawled: number
  rejected: { reason: string; company: string }[]
  duplicates: number
  qualifiedToday: number
  dailyTarget: number
  notes: string
}

export async function runProspecting(input: { target?: Partial<TargetMarket> | null; limit?: number; trigger?: string; userId?: string | null } = {}): Promise<ProspectingSummary> {
  const savedTarget = normalizeTarget(await getSetting('targetMarket'))
  const provided = normalizeTarget(input.target)
  const target: TargetMarket = {
    industries: provided.industries.length ? provided.industries : savedTarget.industries,
    geographies: provided.geographies.length ? provided.geographies : savedTarget.geographies,
    profile: provided.profile || savedTarget.profile,
  }
  if (target.industries.length === 0 && !target.profile) {
    throw new ValidationError('Set a target market (industries and locations) before running prospecting')
  }
  const limit = Math.max(1, Math.min(25, Math.floor(Number(input.limit) || 10)))
  if (!isSearxngConfigured()) throw new ConfigError('SearXNG is not configured (SEARXNG_BASE_URL)')
  if (!isAiConfigured()) throw new ConfigError('AI gateway is not configured')
  const agent = await getAgentByKey('prospecting')
  const health = agentHealth(agent)
  if (!health.ready) throw new ConfigError(`Prospecting Agent is not ready: ${health.reasons.join('; ')}`)

  const queries = buildProspectingQueries(target)
  const resultMap = new Map<string, { title: string; url: string; content: string }>()
  for (const q of queries) {
    try {
      const results = await searxngSearch(q, 8)
      for (const r of results) {
        const domain = normalizeDomain(r.url)
        if (!domain || !isLikelyCompanyDomain(domain)) continue
        if (!resultMap.has(r.url)) resultMap.set(r.url, r)
      }
    } catch (err) {
      console.error('[v0] search query failed:', q, (err as Error).message)
    }
  }
  const searchResults = Array.from(resultMap.values())
  if (searchResults.length === 0) {
    await notifyCeo({
      type: 'prospecting_empty',
      priority: 'normal',
      title: 'Prospecting run found no usable results',
      body: `Queries: ${queries.join(' | ')}. No company pages were returned by search.`,
      link: '/ceo/prospects',
    })
    return {
      runId: '',
      queries,
      searchResults: 0,
      sourcesRetrieved: 0,
      candidatesExtracted: 0,
      created: 0,
      readyForOutreach: 0,
      qualifiedWithoutEmail: 0,
      qualifiedWithoutPhone: 0,
      qualifiedWithoutContactPerson: 0,
      withWhatsApp: 0,
      pagesCrawled: 0,
      rejected: [],
      duplicates: 0,
      qualifiedToday: 0,
      dailyTarget: await getSetting('prospectDailyTarget'),
      notes: 'No search results matched company domains.',
    }
  }

  // Phase 1 — company discovery from retrieved search sources.
  const sources = await fetchSources(searchResults, 20)
  if (sources.length === 0) throw new ConfigError('No pages could be retrieved for extraction')

  const sourceBlock = sources
    .map((s, i) => `SOURCE ${i + 1}\nURL: ${s.url}\nTEXT:\n${s.text}`)
    .join('\n\n')
  const userPrompt = [
    `Target market brief:`,
    `Industries: ${target.industries.join(', ') || 'not specified'}`,
    `Geographies: ${target.geographies.join(', ') || 'not specified'}`,
    `Profile: ${target.profile || 'not specified'}`,
    `Maximum companies to return: ${limit}`,
    `Queries used: ${queries.join(' | ')}`,
    '',
    'Retrieved sources (only these may be cited):',
    sourceBlock,
    '',
    'Extract the best matching real companies now. This step is company discovery only — contact details are read from each company website afterwards, so do not include emails, phone numbers or people. Return JSON only.',
  ].join('\n')

  const extraction = await runAgent({
    agentKey: 'prospecting',
    taskType: 'prospect.extract',
    system: 'You are the Prospecting Agent for Skyline AI. Extract real companies only from the provided retrieved sources, with verbatim evidence. Return JSON only.',
    user: userPrompt,
    schema: ProspectExtractionSchema,
    trigger: input.trigger ?? 'ceo',
    userId: input.userId ?? null,
    inputSummary: `Target: ${target.industries.join(', ')} / ${target.geographies.join(', ')}; ${sources.length} sources`,
    maxTokens: 3200,
    timeoutMs: 60_000,
  })

  const outreachEnabled = await getSetting('outreachEnabled')
  const rejected: { reason: string; company: string }[] = []
  const seenKeys = new Set<string>()
  let duplicates = 0

  interface AcceptedCandidate {
    candidate: ReturnType<typeof sanitizeCandidate>
    websiteDomain: string
    dedupeKey: string
  }
  const accepted: AcceptedCandidate[] = []

  for (const raw of extraction.data.companies) {
    if (accepted.length >= limit) break
    const candidate = sanitizeCandidate(raw)
    // Contact details are only accepted from the company's own website (phase 2).
    candidate.contactEmail = null
    const grounding = verifyEvidenceGrounding(candidate, sources)
    const websiteDomain = normalizeDomain(candidate.website)
    if (!websiteDomain || !isLikelyCompanyDomain(websiteDomain)) {
      rejected.push({ reason: 'invalid_or_third_party_website', company: candidate.companyName || '(unnamed)' })
      continue
    }
    if (!grounding.ok) {
      rejected.push({ reason: grounding.issues.join(','), company: candidate.companyName || websiteDomain })
      continue
    }
    const dedupeKey = prospectDedupeKey({ domain: websiteDomain, companyName: candidate.companyName, country: candidate.country })
    if (seenKeys.has(dedupeKey)) {
      duplicates += 1
      continue
    }
    seenKeys.add(dedupeKey)
    if (await Prospect.exists({ dedupeKey })) {
      duplicates += 1
      continue
    }
    accepted.push({ candidate, websiteDomain, dedupeKey })
  }

  // Phase 2 — read each company's own website for contact details.
  const deadline = Date.now() + RUN_DEADLINE_MS
  let aiContactCalls = 0
  const claimAiBudget = () => {
    if (aiContactCalls >= MAX_AI_CONTACT_CALLS || Date.now() >= deadline) return false
    aiContactCalls += 1
    return true
  }
  const enrichments = await mapWithConcurrency(accepted, ENRICH_CONCURRENCY, async (item) => {
    const countryHints = [item.candidate.country ?? '', ...target.geographies].filter(Boolean)
    const useAi = claimAiBudget()
    try {
      return await enrichCompanyContacts({
        companyName: item.candidate.companyName,
        website: item.candidate.website,
        countryHints,
        useAi,
        isSuppressed: (email) => isSuppressed(email),
      })
    } catch (err) {
      console.error('[v0] contact enrichment failed for', item.websiteDomain, (err as Error).message)
      return emptyContactEnrichment()
    }
  })

  // Phase 3 — persist prospects with verified contact details only.
  let created = 0
  let readyForOutreach = 0
  let qualifiedWithoutEmail = 0
  let qualifiedWithoutPhone = 0
  let qualifiedWithoutContactPerson = 0
  let withWhatsApp = 0
  let pagesCrawled = 0

  for (let i = 0; i < accepted.length; i += 1) {
    const { candidate, websiteDomain, dedupeKey } = accepted[i]
    const contact = enrichments[i] ?? emptyContactEnrichment()
    pagesCrawled += contact.pagesCrawled.length

    const readiness = contactReadiness({
      contactEmail: contact.contactEmail,
      contactPhone: contact.contactPhone,
      contactName: contact.contactName,
      contactRole: contact.contactRole,
    } satisfies ContactFields)
    candidate.contactEmail = contact.contactEmail
    const missingFields = Array.from(new Set([...inferMissingFields(candidate), ...readiness.missing]))
    const score = qualificationScore(candidate, target)
    const canContact = readiness.ready && outreachEnabled
    const status = canContact ? 'ready_for_conversation' : 'qualified'

    try {
      const doc = await Prospect.create({
        companyName: candidate.companyName.slice(0, 200),
        domain: websiteDomain,
        website: candidate.website,
        dedupeKey,
        industry: candidate.industry,
        city: candidate.city,
        country: candidate.country,
        description: candidate.description,
        fitReason: candidate.fitReason,
        contactName: contact.contactName,
        contactRole: contact.contactRole,
        contactEmail: contact.contactEmail,
        contactEmailSource: contact.contactEmailSource,
        contactEmailKind: contact.contactEmailKind,
        contactPhone: contact.contactPhone,
        contactPhoneRaw: contact.contactPhoneRaw,
        contactPhoneSource: contact.contactPhoneSource,
        contactPhoneType: contact.contactPhoneType,
        whatsappNumber: contact.whatsappNumber,
        whatsappSource: contact.whatsappSource,
        contacts: contact.contacts,
        pagesCrawled: contact.pagesCrawled,
        sourceUrls: candidate.sourceUrls,
        evidence: candidate.evidence.map((e) => ({ sourceUrl: e.sourceUrl, snippet: e.snippet, retrievedAt: new Date() })),
        lastCheckedAt: new Date(),
        qualificationStatus: status,
        qualificationScore: score,
        missingFields,
        target,
        createdByAgent: 'prospecting',
      })
      created += 1
      if (contact.whatsappNumber) withWhatsApp += 1
      if (status === 'ready_for_conversation') {
        readyForOutreach += 1
        await emitEvent({
          type: 'prospect.qualified',
          entityType: 'prospect',
          entityId: String(doc._id),
          payload: { prospectId: String(doc._id) },
          idempotencyKey: `prospect.qualified:${doc._id}`,
        })
      } else {
        if (readiness.missing.includes('contactEmail')) qualifiedWithoutEmail += 1
        if (readiness.missing.includes('contactPhone')) qualifiedWithoutPhone += 1
        if (readiness.missing.includes('contactName') || readiness.missing.includes('contactRole')) qualifiedWithoutContactPerson += 1
      }
    } catch (err) {
      if ((err as { code?: number }).code === 11000) duplicates += 1
      else throw err
    }
  }

  const dayStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()))
  const qualifiedToday = await Prospect.countDocuments({ createdAt: { $gte: dayStart }, qualificationStatus: { $ne: 'duplicate' } })
  const dailyTarget = await getSetting('prospectDailyTarget')
  const missingContact = created - readyForOutreach

  await audit({
    actorType: 'agent',
    actorName: 'Prospecting Agent',
    action: 'prospecting.run',
    entityType: 'agent_run',
    entityId: extraction.runId,
    summary: `Prospecting run: ${created} new prospects (${readyForOutreach} ready for outreach), ${missingContact} missing contact details, ${duplicates} duplicates, ${rejected.length} rejected by evidence checks`,
    metadata: {
      target,
      queries,
      searchResults: searchResults.length,
      sources: sources.length,
      limit,
      pagesCrawled,
      aiContactCalls,
      withWhatsApp,
    },
  })
  await notifyCeo({
    type: 'prospecting_complete',
    priority: 'normal',
    title: `Prospecting run complete: ${created} new prospect${created === 1 ? '' : 's'}`,
    body: `${readyForOutreach} ready for outreach with a verified email, phone and named contact; ${missingContact} qualified but missing contact details (${qualifiedWithoutEmail} without email, ${qualifiedWithoutPhone} without phone, ${qualifiedWithoutContactPerson} without a named contact with role). ${duplicates} duplicates, ${rejected.length} rejected by evidence checks. Today's total: ${qualifiedToday}/${dailyTarget}.`,
    link: '/ceo/prospects',
    dedupeKey: `prospecting-run:${extraction.runId}`,
  })
  if (dailyTarget > 0 && qualifiedToday < dailyTarget) {
    const dateKey = dayStart.toISOString().slice(0, 10)
    await notifyCeo({
      type: 'prospecting_below_target',
      priority: 'important',
      title: `Prospecting below daily target (${qualifiedToday}/${dailyTarget})`,
      body: 'Quality rules were not relaxed to reach the target. Run prospecting again with a broader target market if you want more prospects today.',
      link: '/ceo/prospects',
      dedupeKey: `prospecting-target:${dateKey}`,
    })
  }

  return {
    runId: extraction.runId,
    queries,
    searchResults: searchResults.length,
    sourcesRetrieved: sources.length,
    candidatesExtracted: extraction.data.companies.length,
    created,
    readyForOutreach,
    qualifiedWithoutEmail,
    qualifiedWithoutPhone,
    qualifiedWithoutContactPerson,
    withWhatsApp,
    pagesCrawled,
    rejected,
    duplicates,
    qualifiedToday,
    dailyTarget,
    notes: extraction.data.notes,
  }
}

// ---------------------------------------------------------------------------
// Prospect queries and manual controls
// ---------------------------------------------------------------------------

export async function listProspects(filter: { status?: string; search?: string; page?: number; limit?: number } = {}) {
  const query: Record<string, unknown> = {}
  if (filter.status) query.qualificationStatus = filter.status
  if (filter.search) {
    const rx = new RegExp(filter.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    query.$or = [{ companyName: rx }, { domain: rx }, { industry: rx }, { country: rx }]
  }
  const page = Math.max(1, Number(filter.page) || 1)
  const limit = Math.max(1, Math.min(100, Number(filter.limit) || 25))
  const [items, total] = await Promise.all([
    Prospect.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Prospect.countDocuments(query),
  ])
  const statusCounts = await Prospect.aggregate([{ $group: { _id: '$qualificationStatus', count: { $sum: 1 } } }])
  return {
    items: (items as any[]).map((p) => ({ ...p, id: String(p._id) })),
    total,
    page,
    pages: Math.ceil(total / limit),
    statusCounts: Object.fromEntries(statusCounts.map((s) => [s._id, s.count])),
  }
}

export async function getProspect(id: string) {
  const prospect: any = await Prospect.findById(id).lean()
  if (!prospect) throw new NotFoundError('Prospect not found')
  const conversation: any = await Conversation.findOne({ prospectId: prospect._id }).sort({ createdAt: -1 }).lean()
  const customer: any = prospect.customerId ? await Customer.findById(prospect.customerId).lean() : null
  return {
    ...prospect,
    id: String(prospect._id),
    conversation: conversation ? { id: String(conversation._id), status: conversation.status, subject: conversation.subject } : null,
    customer: customer ? { id: String(customer._id), name: customer.name, email: customer.email, sampleUsed: customer.sampleUsed } : null,
  }
}

export async function rejectProspect(actor: { id: string; name: string }, id: string, reason: string) {
  if (!reason?.trim()) throw new ValidationError('A reason is required to reject a prospect')
  const prospect = await Prospect.findById(id)
  if (!prospect) throw new NotFoundError('Prospect not found')
  if (['contacted', 'responded', 'opted_out'].includes(prospect.qualificationStatus)) {
    throw new ConflictError('A prospect who has already been contacted cannot be rejected')
  }
  prospect.qualificationStatus = 'rejected'
  prospect.rejectionReason = reason.trim().slice(0, 500)
  await prospect.save()
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'prospect.rejected', entityType: 'prospect', entityId: id, summary: `Rejected prospect: ${reason.slice(0, 120)}` })
  return prospect.toObject()
}

export interface ManualContactInput {
  email?: string
  phone?: string
  contactName?: string
  contactRole?: string
  whatsapp?: string
  sourceNote?: string
}

export async function setProspectContact(actor: { id: string; name: string }, id: string, input: ManualContactInput) {
  const prospect = await Prospect.findById(id)
  if (!prospect) throw new NotFoundError('Prospect not found')
  if (['contacted', 'responded', 'opted_out', 'rejected', 'duplicate'].includes(prospect.qualificationStatus)) {
    throw new ConflictError(`This prospect is "${prospect.qualificationStatus}" and cannot be edited here`)
  }
  const sourceNote = (input.sourceNote ?? '').trim().slice(0, 120)
  const sourceLabel = `manual:${actor.name}${sourceNote ? ` (${sourceNote})` : ''}`
  const target = (prospect.target ?? {}) as { geographies?: string[] }
  const hints = [prospect.country ?? '', ...(Array.isArray(target.geographies) ? target.geographies : [])]
  const updated: string[] = []

  if (input.email !== undefined && input.email.trim() !== '') {
    const email = normalizeEmail(input.email)
    if (!email) throw new ValidationError('A valid email address is required')
    if (await isSuppressed(email)) throw new ConflictError('This address is on the suppression list')
    prospect.contactEmail = email
    prospect.contactEmailSource = sourceLabel
    prospect.contactEmailKind = emailBelongsToCompany(email, prospect.domain) ?? null
    updated.push('email')
  }
  if (input.phone !== undefined && input.phone.trim() !== '') {
    const normalized = normalizePhone(input.phone, hints)
    if (!normalized.valid || !normalized.e164) {
      throw new ValidationError('A valid phone number is required — use international format, e.g. +49 30 1234567')
    }
    prospect.contactPhone = normalized.e164
    prospect.contactPhoneRaw = input.phone.trim().slice(0, 40)
    prospect.contactPhoneSource = sourceLabel
    prospect.contactPhoneType = 'unknown'
    updated.push('phone')
  }
  if (input.whatsapp !== undefined && input.whatsapp.trim() !== '') {
    const normalized = normalizePhone(input.whatsapp, hints)
    if (!normalized.valid || !normalized.e164) {
      throw new ValidationError('A valid WhatsApp number is required — use international format, e.g. +49 170 1234567')
    }
    prospect.whatsappNumber = normalized.e164
    prospect.whatsappSource = sourceLabel
    updated.push('whatsapp')
  }
  if (input.contactName !== undefined) {
    const name = input.contactName.replace(/\s+/g, ' ').trim().slice(0, 120)
    if (name) {
      prospect.contactName = name
      updated.push('contact person')
    }
  }
  if (input.contactRole !== undefined) {
    const role = input.contactRole.replace(/\s+/g, ' ').trim().slice(0, 120)
    if (role) {
      prospect.contactRole = role
      updated.push('role')
    }
  }
  if (updated.length === 0) {
    throw new ValidationError('Provide at least one contact detail (email, phone, contact person, role or WhatsApp)')
  }

  const readiness = contactReadiness(prospect)
  const otherMissing = (prospect.missingFields as string[]).filter(
    (field) => !(CONTACT_REQUIREMENT_FIELDS as readonly string[]).includes(field),
  )
  prospect.missingFields = [...otherMissing, ...readiness.missing]

  let promoted = false
  if (readiness.ready && (await getSetting('outreachEnabled')) && prospect.qualificationStatus === 'qualified') {
    prospect.qualificationStatus = 'ready_for_conversation'
    promoted = true
  }
  await prospect.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'prospect.contact.added',
    entityType: 'prospect',
    entityId: id,
    summary: `Updated contact details (${updated.join(', ')})${sourceNote ? ` — ${sourceNote.slice(0, 80)}` : ''}`,
  })
  if (promoted) {
    await emitEvent({ type: 'prospect.qualified', entityType: 'prospect', entityId: id, payload: { prospectId: id }, idempotencyKey: `prospect.qualified:${id}` })
  }
  return prospect.toObject()
}
