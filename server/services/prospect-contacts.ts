import { z } from 'zod'
import { crawlCompanySite, type PageDocument } from '../integrations/webpage'
import { runAgent } from './agents'
import {
  digitsOnly,
  emailBelongsToCompany,
  normalizeEmail,
  normalizePhone,
  pickPrimaryContact,
  registrableDomain,
  squeezeText,
  textContains,
  type ContactRecord,
} from '../core/contacts'

const ContactExtractionSchema = z.object({
  contacts: z
    .array(
      z.object({
        name: z.string().default(''),
        role: z.string().nullable().optional(),
        email: z.string().nullable().optional(),
        phone: z.string().nullable().optional(),
        whatsapp: z.string().nullable().optional(),
        sourceUrl: z.string().default(''),
        evidence: z.string().default(''),
      }),
    )
    .default([]),
  generalEmail: z.string().nullable().optional(),
  generalPhone: z.string().nullable().optional(),
  whatsapp: z.string().nullable().optional(),
  notes: z.string().default(''),
})

export type ContactExtractionResult = z.infer<typeof ContactExtractionSchema>

export interface EmailChannel {
  value: string
  kind: 'organization_domain' | 'freemail'
  sourceUrl: string
}

export interface PhoneChannel {
  e164: string
  raw: string
  sourceUrl: string
  type: 'mobile' | 'landline' | 'unknown'
  whatsapp: boolean
}

export interface DeterministicChannels {
  emails: EmailChannel[]
  phones: PhoneChannel[]
}

export interface CompanyContactEnrichment {
  contacts: ContactRecord[]
  contactName: string | null
  contactRole: string | null
  contactEmail: string | null
  contactEmailKind: 'organization_domain' | 'freemail' | null
  contactEmailSource: string | null
  contactPhone: string | null
  contactPhoneRaw: string | null
  contactPhoneSource: string | null
  contactPhoneType: 'mobile' | 'landline' | 'unknown' | null
  whatsappNumber: string | null
  whatsappSource: string | null
  pagesCrawled: string[]
}

export function emptyContactEnrichment(): CompanyContactEnrichment {
  return {
    contacts: [],
    contactName: null,
    contactRole: null,
    contactEmail: null,
    contactEmailKind: null,
    contactEmailSource: null,
    contactPhone: null,
    contactPhoneRaw: null,
    contactPhoneSource: null,
    contactPhoneType: null,
    whatsappNumber: null,
    whatsappSource: null,
    pagesCrawled: [],
  }
}

const GENERIC_NAME_RE =
  /^(sales|support|info|office|contact|team|service|reception|admin|hello|helpdesk|marketing|hr|jobs|careers|press|media|billing|accounts?)(\s+(team|department|desk|office))?$/i

function cleanPersonName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’.,;:()\-]+|[\s"'“”‘’.,;:()\-]+$/g, '')
    .trim()
  if (value.length < 2 || value.length > 80) return null
  if (/[@/\d<>|]/.test(value)) return null
  if (GENERIC_NAME_RE.test(value)) return null
  if (!/[a-zà-ÿ]/i.test(value)) return null
  return value
}

function cleanRole(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s,;:\-]+|[\s,;:\-]+$/g, '')
    .slice(0, 80)
  if (value.length < 2 || /@|https?:\/\//i.test(value)) return null
  return value
}

function pageContaining(
  pages: PageDocument[],
  needle: string,
  opts: { minLen?: number; allowDigits?: boolean } = {},
): PageDocument | null {
  for (const page of pages) {
    if (textContains(page.text, needle, opts) || textContains(page.html, needle, opts)) return page
  }
  return null
}

/** Extracts emails, phones and WhatsApp numbers verbatim from crawled pages. */
export function collectDeterministicChannels(
  pages: PageDocument[],
  input: { companyDomain: string; countryHints: string[] },
): DeterministicChannels {
  const emails: EmailChannel[] = []
  const phones: PhoneChannel[] = []

  const addEmail = (raw: string, sourceUrl: string) => {
    const value = normalizeEmail(raw)
    if (!value) return
    const kind = emailBelongsToCompany(value, input.companyDomain)
    if (!kind) return
    if (emails.some((e) => e.value === value)) return
    emails.push({ value, kind, sourceUrl })
  }
  const addPhone = (raw: string, sourceUrl: string, kindHint: PhoneChannel['type'] | null, whatsapp: boolean) => {
    const normalized = normalizePhone(raw, input.countryHints)
    if (!normalized.valid || !normalized.e164) return
    const existing = phones.find((p) => p.e164 === normalized.e164)
    if (existing) {
      if (whatsapp) existing.whatsapp = true
      if (existing.type === 'unknown' && kindHint) existing.type = kindHint
      return
    }
    phones.push({
      e164: normalized.e164,
      raw: raw.trim(),
      sourceUrl,
      type: kindHint ?? (whatsapp ? 'mobile' : 'unknown'),
      whatsapp,
    })
  }

  for (const page of pages) {
    for (const signal of page.emails) addEmail(signal.value, page.url)
    for (const signal of page.phones) addPhone(signal.raw, page.url, signal.kindHint, signal.whatsapp)
    for (const entry of page.jsonLd) {
      if (entry.email) addEmail(entry.email, page.url)
      if (entry.phone) addPhone(entry.phone, page.url, null, false)
    }
  }

  emails.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'organization_domain' ? -1 : 1))
  return { emails, phones }
}

function groundedEmail(email: string, channels: DeterministicChannels, pages: PageDocument[]): PageDocument | boolean {
  const channel = channels.emails.find((e) => e.value === email)
  if (channel) return true
  return pageContaining(pages, email, { minLen: 6 }) ?? false
}

function groundedPhone(e164: string, raw: string | null | undefined, channels: DeterministicChannels, pages: PageDocument[]): boolean {
  if (channels.phones.some((p) => p.e164 === e164)) return true
  if (raw && pageContaining(pages, raw, { minLen: 6, allowDigits: true })) return true
  const digits = digitsOnly(e164)
  return pages.some((page) => digitsOnly(page.text).includes(digits) || digitsOnly(page.html).includes(digits))
}

export interface ValidatedExtraction {
  contacts: ContactRecord[]
  generalEmails: string[]
  generalPhones: string[]
  whatsapps: string[]
}

/**
 * Evidence + format gate for model-extracted contacts: the evidence quote must
 * exist verbatim on a crawled company page and mention the person, and every
 * channel must be grounded on the same website and pass format validation.
 */
export function validateExtractedContacts(
  ai: ContactExtractionResult,
  pages: PageDocument[],
  channels: DeterministicChannels,
  input: { companyName: string; companyDomain: string; countryHints: string[] },
): ValidatedExtraction {
  const contacts: ContactRecord[] = []
  const generalEmails: string[] = []
  const generalPhones: string[] = []
  const whatsapps: string[] = []

  const companyNameLower = input.companyName.trim().toLowerCase()

  for (const raw of ai.contacts ?? []) {
    const name = cleanPersonName(raw.name)
    if (!name) continue
    if (companyNameLower && name.toLowerCase() === companyNameLower) continue
    if (!pageContaining(pages, name, { minLen: 3 })) continue

    const evidence = typeof raw.evidence === 'string' ? raw.evidence.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
    if (evidence.length < 8) continue
    const evidencePage = pageContaining(pages, evidence, { minLen: 8 })
    if (!evidencePage) continue
    if (!squeezeText(evidence).includes(squeezeText(name))) continue

    const role = cleanRole(raw.role)
    let email: string | null = null
    if (raw.email) {
      const normalized = normalizeEmail(raw.email)
      if (normalized && emailBelongsToCompany(normalized, input.companyDomain) && groundedEmail(normalized, channels, pages)) {
        email = normalized
      }
    }
    let phone: string | null = null
    if (raw.phone) {
      const normalized = normalizePhone(raw.phone, input.countryHints)
      if (normalized.valid && normalized.e164 && groundedPhone(normalized.e164, raw.phone, channels, pages)) {
        phone = normalized.e164
      }
    }
    let whatsapp: string | null = null
    if (raw.whatsapp) {
      const normalized = normalizePhone(raw.whatsapp, input.countryHints)
      if (normalized.valid && normalized.e164 && channels.phones.some((p) => p.e164 === normalized.e164 && p.whatsapp)) {
        whatsapp = normalized.e164
      }
    }
    contacts.push({ name, role, email, phone, whatsapp, sourceUrl: evidencePage.url, evidence })
  }

  if (ai.generalEmail) {
    const email = normalizeEmail(ai.generalEmail)
    if (email && emailBelongsToCompany(email, input.companyDomain) && groundedEmail(email, channels, pages)) {
      generalEmails.push(email)
    }
  }
  if (ai.generalPhone) {
    const normalized = normalizePhone(ai.generalPhone, input.countryHints)
    if (normalized.valid && normalized.e164 && groundedPhone(normalized.e164, ai.generalPhone, channels, pages)) {
      generalPhones.push(normalized.e164)
    }
  }
  if (ai.whatsapp) {
    const normalized = normalizePhone(ai.whatsapp, input.countryHints)
    if (normalized.valid && normalized.e164 && channels.phones.some((p) => p.e164 === normalized.e164 && p.whatsapp)) {
      whatsapps.push(normalized.e164)
    }
  }

  return { contacts, generalEmails, generalPhones, whatsapps }
}

/** Named people published in JSON-LD structured data (founder / employee / Person). */
export function contactsFromJsonLd(
  pages: PageDocument[],
  channels: DeterministicChannels,
  input: { companyName: string; companyDomain: string; countryHints: string[] },
): ContactRecord[] {
  const contacts: ContactRecord[] = []
  const companyNameLower = input.companyName.trim().toLowerCase()
  for (const page of pages) {
    for (const entry of page.jsonLd) {
      if (entry.kind !== 'person' || !entry.name) continue
      const name = cleanPersonName(entry.name)
      if (!name || name.toLowerCase() === companyNameLower) continue
      if (!pageContaining([page], name, { minLen: 3 })) continue
      const role = cleanRole(entry.role)
      let email: string | null = null
      if (entry.email) {
        const normalized = normalizeEmail(entry.email)
        if (normalized && emailBelongsToCompany(normalized, input.companyDomain) && groundedEmail(normalized, channels, pages)) {
          email = normalized
        }
      }
      let phone: string | null = null
      if (entry.phone) {
        const normalized = normalizePhone(entry.phone, input.countryHints)
        if (normalized.valid && normalized.e164 && groundedPhone(normalized.e164, entry.phone, channels, pages)) {
          phone = normalized.e164
        }
      }
      contacts.push({ name, role, email, phone, whatsapp: null, sourceUrl: page.url, evidence: name })
    }
  }
  return contacts
}

/** Merges contacts found by the model and in structured data without inventing fields. */
export function mergeContacts(list: ContactRecord[]): ContactRecord[] {
  const byIdentity = new Map<string, ContactRecord>()
  for (const contact of list) {
    if (!contact.name) continue
    const identity = contact.email
      ? `email:${contact.email}`
      : contact.phone
        ? `phone:${contact.phone}`
        : `name:${contact.name.toLowerCase()}|${(contact.role ?? '').toLowerCase()}`
    const existing = byIdentity.get(identity)
    if (!existing) {
      byIdentity.set(identity, { ...contact })
      continue
    }
    byIdentity.set(identity, {
      name: existing.name || contact.name,
      role: existing.role || contact.role,
      email: existing.email || contact.email,
      phone: existing.phone || contact.phone,
      whatsapp: existing.whatsapp || contact.whatsapp,
      sourceUrl: existing.sourceUrl || contact.sourceUrl,
      evidence: existing.evidence || contact.evidence,
    })
  }
  const byPerson = new Map<string, ContactRecord>()
  for (const contact of byIdentity.values()) {
    const personKey = `${contact.name.toLowerCase()}|${(contact.role ?? '').toLowerCase()}`
    const existing = byPerson.get(personKey)
    if (!existing) {
      byPerson.set(personKey, contact)
      continue
    }
    byPerson.set(personKey, {
      ...existing,
      email: existing.email || contact.email,
      phone: existing.phone || contact.phone,
      whatsapp: existing.whatsapp || contact.whatsapp,
      sourceUrl: existing.sourceUrl || contact.sourceUrl,
      evidence: existing.evidence || contact.evidence,
    })
  }
  return Array.from(byPerson.values()).slice(0, 8)
}

async function extractContactsWithAi(
  input: { companyName: string; website: string; countryHints: string[] },
  pages: PageDocument[],
  channels: DeterministicChannels,
): Promise<ContactExtractionResult> {
  const pageBlock = pages
    .map((page, index) => `SOURCE ${index + 1}\nURL: ${page.url}\nPAGE TITLE: ${page.title || '(untitled)'}\nTEXT:\n${page.text.slice(0, 3500)}`)
    .join('\n\n')
    .slice(0, 18_000)
  const channelLines = [
    ...channels.emails.map((email) => `- Email: ${email.value} (${email.kind}) [${email.sourceUrl}]`),
    ...channels.phones.map(
      (phone) => `- Phone: ${phone.raw} (${phone.e164 ?? 'unparsed'}, ${phone.type}${phone.whatsapp ? ', WhatsApp' : ''}) [${phone.sourceUrl}]`,
    ),
  ]

  const prompt = [
    `Company: ${input.companyName}`,
    `Website: ${input.website}`,
    `Target locations (for national phone numbers): ${input.countryHints.join(', ') || 'not specified'}`,
    '',
    'Extract the contact details published on this company\'s own website. Follow these rules exactly:',
    '- Use ONLY the pages below. Never use memory, search results or third-party sites.',
    '- Never guess, construct, translate or pattern-infer an email address, phone number or person name.',
    '- "contacts": named people whose name literally appears in the page text, with their stated role/job title (role null if the page does not state one).',
    '- For each contact: "sourceUrl" is the exact URL of the page where the person appears; "evidence" is a verbatim quote of 8-200 characters copied from that page that contains the person\'s name.',
    '- A contact\'s email, phone or whatsapp may be filled only when these pages state it for that person; otherwise null.',
    '- "generalEmail" / "generalPhone" / "whatsapp": the company\'s published channels only if literally present on the pages; otherwise null.',
    '- whatsapp only when a page mentions WhatsApp or links to wa.me / api.whatsapp.com.',
    '- Prefer decision makers (owner, founder, managing director, CEO, head of ...) when the site names them.',
    '- Fewer real details is better than invented ones. Omit anything the pages do not support.',
    '',
    'Company website pages:',
    pageBlock,
    '',
    'Channels already detected verbatim on these pages (for reference only):',
    channelLines.length ? channelLines.join('\n').slice(0, 4000) : '(none detected)',
    '',
    'Return JSON only: {"contacts":[{"name":string,"role":string|null,"email":string|null,"phone":string|null,"whatsapp":string|null,"sourceUrl":string,"evidence":string}],"generalEmail":string|null,"generalPhone":string|null,"whatsapp":string|null,"notes":string}',
  ].join('\n')

  const result = await runAgent({
    agentKey: 'prospecting',
    taskType: 'prospect.contacts',
    system:
      'You are the Prospecting Agent for Skyline AI. You extract contact details for ONE company from that company\'s own website pages only, with verbatim evidence. Never guess emails, phone numbers, names or roles. Return JSON only.',
    user: prompt,
    schema: ContactExtractionSchema,
    inputSummary: `Contacts for ${input.companyName} from ${pages.length} company website page(s)`,
    maxTokens: 1600,
    timeoutMs: 25_000,
    maxAttempts: 1,
  })
  return result.data
}

export interface EnrichCompanyContactsInput {
  companyName: string
  website: string
  countryHints: string[]
  useAi: boolean
  isSuppressed?: (email: string) => Promise<boolean> | boolean
}

/**
 * Reads the company's own website and returns verified contact details.
 * Deterministic extraction always runs; the model is used when budget allows
 * and its output only survives the evidence gate.
 */
export async function enrichCompanyContacts(input: EnrichCompanyContactsInput): Promise<CompanyContactEnrichment> {
  let companyDomain = ''
  try {
    companyDomain = registrableDomain(new URL(input.website).hostname)
  } catch {
    return emptyContactEnrichment()
  }
  const pages = await crawlCompanySite(input.website, { maxPages: 5, maxChars: 6000 })
  const pagesCrawled = pages.map((page) => page.url)
  if (pages.length === 0) return { ...emptyContactEnrichment(), pagesCrawled }

  const channels = collectDeterministicChannels(pages, { companyDomain, countryHints: input.countryHints })
  const context = { companyName: input.companyName, companyDomain, countryHints: input.countryHints }

  let ai: ContactExtractionResult | null = null
  if (input.useAi) {
    try {
      ai = await extractContactsWithAi(input, pages, channels)
    } catch {
      ai = null
    }
  }

  const validated = ai
    ? validateExtractedContacts(ai, pages, channels, context)
    : { contacts: [], generalEmails: [], generalPhones: [], whatsapps: [] }
  const contacts = mergeContacts([...validated.contacts, ...contactsFromJsonLd(pages, channels, context)])

  const emailPool: EmailChannel[] = [...channels.emails]
  for (const email of validated.generalEmails) {
    if (emailPool.some((e) => e.value === email)) continue
    const kind = emailBelongsToCompany(email, companyDomain)
    if (!kind) continue
    const page = pageContaining(pages, email, { minLen: 6 })
    emailPool.push({ value: email, kind, sourceUrl: page?.url ?? pages[0].url })
  }
  emailPool.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'organization_domain' ? -1 : 1))

  const phonePool: PhoneChannel[] = [...channels.phones]
  for (const e164 of validated.generalPhones) {
    if (phonePool.some((p) => p.e164 === e164)) continue
    const digits = digitsOnly(e164)
    const page = pages.find((p) => digitsOnly(p.html).includes(digits) || digitsOnly(p.text).includes(digits))
    if (page) phonePool.push({ e164, raw: e164, sourceUrl: page.url, type: 'unknown', whatsapp: false })
  }
  const whatsappPool: PhoneChannel[] = channels.phones.filter((p) => p.whatsapp)

  const suppressed = async (email: string | null): Promise<boolean> => {
    if (!email || !input.isSuppressed) return false
    try {
      return await input.isSuppressed(email)
    } catch {
      return false
    }
  }

  const usableEmails: EmailChannel[] = []
  for (const entry of emailPool) {
    if (!(await suppressed(entry.value))) usableEmails.push(entry)
  }
  const finalContacts: ContactRecord[] = []
  for (const contact of contacts) {
    const email = contact.email && !(await suppressed(contact.email)) ? contact.email : null
    finalContacts.push({ ...contact, email })
  }
  const primary = pickPrimaryContact(finalContacts)

  const chosenEmail = primary?.email ?? usableEmails[0]?.value ?? null
  const chosenEmailChannel = chosenEmail ? usableEmails.find((e) => e.value === chosenEmail) ?? null : null
  const chosenPhone = primary?.phone ?? phonePool[0]?.e164 ?? null
  const chosenPhoneChannel = chosenPhone ? phonePool.find((p) => p.e164 === chosenPhone) ?? null : null
  const chosenWhatsapp = primary?.whatsapp ?? whatsappPool[0]?.e164 ?? null
  const chosenWhatsappChannel = chosenWhatsapp ? whatsappPool.find((w) => w.e164 === chosenWhatsapp) ?? null : null

  return {
    contacts: finalContacts,
    contactName: primary?.name ?? null,
    contactRole: primary?.role ?? null,
    contactEmail: chosenEmail,
    contactEmailKind: chosenEmail ? chosenEmailChannel?.kind ?? emailBelongsToCompany(chosenEmail, companyDomain) : null,
    contactEmailSource: chosenEmail ? chosenEmailChannel?.sourceUrl ?? primary?.sourceUrl ?? null : null,
    contactPhone: chosenPhone,
    contactPhoneRaw: chosenPhone ? chosenPhoneChannel?.raw ?? primary?.phone ?? null : null,
    contactPhoneSource: chosenPhone ? chosenPhoneChannel?.sourceUrl ?? primary?.sourceUrl ?? null : null,
    contactPhoneType: chosenPhone ? chosenPhoneChannel?.type ?? 'unknown' : null,
    whatsappNumber: chosenWhatsapp,
    whatsappSource: chosenWhatsapp ? chosenWhatsappChannel?.sourceUrl ?? primary?.sourceUrl ?? null : null,
    pagesCrawled,
  }
}
