import { z } from 'zod'
import { Conversation, Customer, Prospect } from '../models'
import { ConfigError, ConflictError, NotFoundError, ValidationError } from '../core/errors'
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
        contactEmail: z.string().nullable().optional(),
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
      const parts = [industry, 'companies', geo].filter(Boolean).join(' ')
      if (parts.trim()) queries.push(parts.trim())
      if (queries.length >= 6) break
    }
    if (queries.length >= 6) break
  }
  if (queries.length === 0 && target.profile) queries.push(target.profile.slice(0, 120))
  return Array.from(new Set(queries)).slice(0, 6)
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

export interface ProspectingSummary {
  runId: string
  queries: string[]
  searchResults: number
  sourcesRetrieved: number
  candidatesExtracted: number
  created: number
  readyForOutreach: number
  qualifiedWithoutEmail: number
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
      rejected: [],
      duplicates: 0,
      qualifiedToday: 0,
      dailyTarget: await getSetting('prospectDailyTarget'),
      notes: 'No search results matched company domains.',
    }
  }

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
    'Extract the best matching real companies now. Return JSON only.',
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
  let created = 0
  let readyForOutreach = 0
  let qualifiedWithoutEmail = 0

  for (const raw of extraction.data.companies) {
    const candidate = sanitizeCandidate(raw)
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
    const exists = await Prospect.exists({ dedupeKey })
    if (exists) {
      duplicates += 1
      continue
    }
    candidate.missingFields = inferMissingFields(candidate)
    let contactEmail: string | null = candidate.contactEmail
    if (contactEmail && (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail) || (await isSuppressed(contactEmail)))) {
      contactEmail = null
      candidate.contactEmail = null
    }
    if (!candidate.missingFields.includes('contactEmail') && !contactEmail) candidate.missingFields.push('contactEmail')
    const score = qualificationScore(candidate, target)
    const canContact = !!contactEmail && !!(await getSetting('outreachEnabled'))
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
        contactEmail,
        contactEmailSource: contactEmail ? 'public_source' : null,
        sourceUrls: candidate.sourceUrls,
        evidence: candidate.evidence.map((e) => ({ sourceUrl: e.sourceUrl, snippet: e.snippet, retrievedAt: new Date() })),
        lastCheckedAt: new Date(),
        qualificationStatus: status,
        qualificationScore: score,
        missingFields: candidate.missingFields,
        target,
        createdByAgent: 'prospecting',
      })
      created += 1
      if (status === 'ready_for_conversation') {
        readyForOutreach += 1
        await emitEvent({
          type: 'prospect.qualified',
          entityType: 'prospect',
          entityId: String(doc._id),
          payload: { prospectId: String(doc._id) },
          idempotencyKey: `prospect.qualified:${doc._id}`,
        })
      } else if (!contactEmail) {
        qualifiedWithoutEmail += 1
      } else if (!outreachEnabled) {
        // qualified, outreach disabled
      }
    } catch (err) {
      if ((err as { code?: number }).code === 11000) duplicates += 1
      else throw err
    }
  }

  const dayStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()))
  const qualifiedToday = await Prospect.countDocuments({ createdAt: { $gte: dayStart }, qualificationStatus: { $ne: 'duplicate' } })
  const dailyTarget = await getSetting('prospectDailyTarget')

  await audit({
    actorType: 'agent',
    actorName: 'Prospecting Agent',
    action: 'prospecting.run',
    entityType: 'agent_run',
    entityId: extraction.runId,
    summary: `Prospecting run: ${created} new prospects (${readyForOutreach} ready for outreach), ${duplicates} duplicates, ${rejected.length} rejected by evidence checks`,
    metadata: { target, queries, searchResults: searchResults.length, sources: sources.length, limit },
  })
  await notifyCeo({
    type: 'prospecting_complete',
    priority: 'normal',
    title: `Prospecting run complete: ${created} new prospect${created === 1 ? '' : 's'}`,
    body: `${readyForOutreach} ready for outreach, ${qualifiedWithoutEmail} without a verified email, ${duplicates} duplicates, ${rejected.length} rejected by evidence checks. Today's total: ${qualifiedToday}/${dailyTarget}.`,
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

export async function setProspectContact(actor: { id: string; name: string }, id: string, input: { email: string; sourceNote?: string }) {
  const email = (input.email ?? '').trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ValidationError('A valid email address is required')
  const prospect = await Prospect.findById(id)
  if (!prospect) throw new NotFoundError('Prospect not found')
  if (['contacted', 'responded', 'opted_out', 'rejected', 'duplicate'].includes(prospect.qualificationStatus)) {
    throw new ConflictError(`This prospect is "${prospect.qualificationStatus}" and cannot be edited here`)
  }
  if (await isSuppressed(email)) throw new ConflictError('This address is on the suppression list')
  prospect.contactEmail = email
  prospect.contactEmailSource = `manual:${actor.name}${input.sourceNote ? ` (${input.sourceNote.slice(0, 120)})` : ''}`
  prospect.missingFields = (prospect.missingFields as string[]).filter((f: string) => f !== 'contactEmail')
  let promoted = false
  if ((await getSetting('outreachEnabled')) && prospect.qualificationStatus === 'qualified') {
    prospect.qualificationStatus = 'ready_for_conversation'
    promoted = true
  }
  await prospect.save()
  await audit({ actorType: 'user', actorId: actor.id, actorName: actor.name, action: 'prospect.contact.added', entityType: 'prospect', entityId: id, summary: `Added verified contact ${email}${input.sourceNote ? ` — ${input.sourceNote.slice(0, 80)}` : ''}` })
  if (promoted) {
    await emitEvent({ type: 'prospect.qualified', entityType: 'prospect', entityId: id, payload: { prospectId: id }, idempotencyKey: `prospect.qualified:${id}` })
  }
  return prospect.toObject()
}
