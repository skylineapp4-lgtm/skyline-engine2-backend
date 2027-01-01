import { stripHtml } from '../core/communication'
import { UpstreamError } from '../core/errors'
import {
  digitsOnly,
  extractEmailsFromText,
  extractObfuscatedEmails,
  extractPhoneCandidates,
  normalizeEmail,
  registrableDomain,
  selectContactPages,
  type PhoneMatch,
} from '../core/contacts'

export interface JsonLdContactEntry {
  kind: 'person' | 'contactPoint' | 'organization'
  name: string | null
  role: string | null
  email: string | null
  phone: string | null
}

export interface PageEmailSignal {
  value: string
  /** The verbatim fragment on the page (mailto link, plain address or disguised form). */
  raw: string
}

export interface PagePhoneSignal {
  raw: string
  kindHint: PhoneMatch['kindHint']
  whatsapp: boolean
}

export interface PageDocument {
  url: string
  title: string
  text: string
  html: string
  links: string[]
  emails: PageEmailSignal[]
  phones: PagePhoneSignal[]
  jsonLd: JsonLdContactEntry[]
}

function decodeHtmlEntities(value: string): string {
  return (value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

function decodeUriSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

type JsonObject = Record<string, unknown>

function asArray(value: unknown): unknown[] {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

const ORG_TYPES = new Set([
  'organization',
  'localbusiness',
  'corporation',
  'store',
  'restaurant',
  'professionalservice',
  'onlinebusiness',
  'ngo',
  'educationalorganization',
  'brand',
  'medicalbusiness',
  'autorepair',
  'hotel',
  'realestateagent',
  'accounting',
  'attorney',
  'financialservice',
  'homeandconstructionbusiness',
  'foodestablishment',
  'sportsactivitylocation',
  'travelagency',
  'wholesaler',
])

function collectJsonLdEntries(node: unknown, entries: JsonLdContactEntry[], depth = 0): void {
  if (depth > 6 || node == null) return
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdEntries(item, entries, depth + 1)
    return
  }
  if (typeof node !== 'object') return
  const obj = node as JsonObject
  const types = asArray(obj['@type']).map((t) => String(t).toLowerCase().replace(/^.*\//, ''))
  const name = str(obj.name)
  const email = normalizeEmail(obj.email)
  const phone = str(obj.telephone)
  const jobTitle = str(obj.jobTitle)
  const isPerson = types.includes('person')
  const isOrg = types.some((t) => ORG_TYPES.has(t))

  if (isPerson || (name && jobTitle)) {
    entries.push({ kind: 'person', name, role: jobTitle, email, phone })
  } else if (isOrg || email || phone) {
    if (email || phone) entries.push({ kind: 'organization', name, role: null, email, phone })
    for (const cp of asArray(obj.contactPoint)) {
      if (!cp || typeof cp !== 'object') continue
      const cpObj = cp as JsonObject
      const cpTypes = asArray(cpObj['@type']).map((t) => String(t).toLowerCase().replace(/^.*\//, ''))
      entries.push({
        kind: cpTypes.includes('person') ? 'person' : 'contactPoint',
        name: str(cpObj.name),
        role: str(cpObj.jobTitle) ?? str(cpObj.contactType),
        email: normalizeEmail(cpObj.email),
        phone: str(cpObj.telephone),
      })
    }
  }

  for (const founder of [...asArray(obj.founder), ...asArray(obj.founders)]) {
    if (typeof founder === 'string' && founder.trim()) {
      entries.push({ kind: 'person', name: founder.trim(), role: 'Founder', email: null, phone: null })
    } else if (founder && typeof founder === 'object') {
      const founderObj = founder as JsonObject
      entries.push({
        kind: 'person',
        name: str(founderObj.name),
        role: str(founderObj.jobTitle) ?? 'Founder',
        email: normalizeEmail(founderObj.email),
        phone: str(founderObj.telephone),
      })
    }
  }
  for (const key of ['employee', 'employees', 'member', 'members']) {
    for (const person of asArray(obj[key])) {
      if (!person || typeof person !== 'object') continue
      const personObj = person as JsonObject
      entries.push({
        kind: 'person',
        name: str(personObj.name),
        role: str(personObj.jobTitle),
        email: normalizeEmail(personObj.email),
        phone: str(personObj.telephone),
      })
    }
  }
  for (const key of ['@graph', 'subOrganization', 'parentOrganization', 'department']) {
    for (const child of asArray(obj[key])) {
      if (child && typeof child === 'object') collectJsonLdEntries(child, entries, depth + 1)
    }
  }
}

/** Parses a fetched HTML page into visible text, links and contact signals. */
export function parsePageDocument(url: string, rawHtml: string, opts: { maxChars?: number } = {}): PageDocument {
  const html = (rawHtml ?? '').slice(0, 400_000)
  const maxChars = opts.maxChars ?? 6000
  const fullText = stripHtml(html).replace(/\s+/g, ' ').trim()
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? stripHtml(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 200) : ''

  const links: string[] = []
  const seenLinks = new Set<string>()
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi)) {
    const href = decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim())
    if (!href || href.startsWith('#') || /^(javascript|data|tel|mailto|sms):/i.test(href)) continue
    try {
      const resolved = new URL(href, url)
      if (!/^https?:$/.test(resolved.protocol)) continue
      resolved.hash = ''
      const value = resolved.toString()
      if (!seenLinks.has(value) && links.length < 400) {
        seenLinks.add(value)
        links.push(value)
      }
    } catch {
      continue
    }
  }

  // --- emails (verbatim signals only) ---
  const emailMap = new Map<string, string>()
  for (const match of html.matchAll(/href\s*=\s*["']mailto:([^"']+)["']/gi)) {
    const raw = decodeHtmlEntities(decodeUriSafe(match[1].split('?')[0]))
    const email = normalizeEmail(raw)
    if (email && !emailMap.has(email)) emailMap.set(email, `mailto:${raw.trim().toLowerCase()}`)
  }
  for (const email of extractEmailsFromText(html)) {
    if (!emailMap.has(email)) emailMap.set(email, email)
  }
  for (const obfuscated of extractObfuscatedEmails(fullText)) {
    if (!emailMap.has(obfuscated.email)) emailMap.set(obfuscated.email, obfuscated.raw)
  }
  const emails: PageEmailSignal[] = Array.from(emailMap.entries()).map(([value, raw]) => ({ value, raw }))

  // --- phones ---
  const phoneMap = new Map<string, PagePhoneSignal>()
  const addPhone = (raw: string, kindHint: PagePhoneSignal['kindHint'], whatsapp: boolean) => {
    const trimmed = decodeHtmlEntities(decodeUriSafe(raw)).trim()
    const digits = digitsOnly(trimmed)
    if (digits.length < 8 || digits.length > 15) return
    const existing = phoneMap.get(digits)
    if (existing) {
      if (whatsapp) existing.whatsapp = true
      if (!existing.kindHint && kindHint) existing.kindHint = kindHint
      return
    }
    phoneMap.set(digits, { raw: trimmed, kindHint, whatsapp })
  }
  for (const match of html.matchAll(/href\s*=\s*["']tel:([^"']+)["']/gi)) {
    addPhone(match[1], null, false)
  }
  for (const match of extractPhoneCandidates(fullText)) {
    addPhone(match.raw, match.kindHint, match.whatsapp)
  }
  for (const match of html.matchAll(
    /(?:wa\.me\/|api\.whatsapp\.com\/send\?phone=|web\.whatsapp\.com\/send\?phone=|whatsapp:\/\/send\?phone=)(\+?\d{7,15})/gi,
  )) {
    addPhone(`+${digitsOnly(match[1])}`, 'mobile', true)
  }
  const phones = Array.from(phoneMap.values())

  // --- structured data ---
  const jsonLd: JsonLdContactEntry[] = []
  const scriptMatches = Array.from(html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)).slice(0, 10)
  for (const match of scriptMatches) {
    const block = match[1].trim().slice(0, 120_000)
    if (!block) continue
    try {
      collectJsonLdEntries(JSON.parse(block), jsonLd)
    } catch {
      continue
    }
  }
  const dedupedJsonLd: JsonLdContactEntry[] = []
  const seenEntries = new Set<string>()
  for (const entry of jsonLd) {
    const key = `${entry.kind}|${entry.name ?? ''}|${entry.role ?? ''}|${entry.email ?? ''}|${entry.phone ?? ''}`.toLowerCase()
    if (seenEntries.has(key)) continue
    seenEntries.add(key)
    dedupedJsonLd.push(entry)
  }
  for (const entry of dedupedJsonLd) {
    if (entry.email && !emailMap.has(entry.email)) {
      emailMap.set(entry.email, entry.email)
      emails.push({ value: entry.email, raw: entry.email })
    }
  }

  return {
    url,
    title,
    text: fullText.slice(0, maxChars),
    html,
    links,
    emails,
    phones,
    jsonLd: dedupedJsonLd,
  }
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (host === '::1' || host === '0.0.0.0' || host === '[::1]') return true
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!v4) return host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  return false
}

/** Fetches one public page and parses its contact signals. Rejects private hosts. */
export async function fetchPageDocument(url: string, opts: { maxChars?: number } = {}): Promise<PageDocument> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new UpstreamError('Invalid URL')
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new UpstreamError('Only http(s) URLs can be fetched')
  if (isPrivateHost(parsed.hostname)) throw new UpstreamError('Refusing to fetch a private host')

  let res: Response
  try {
    res = await fetch(parsed.toString(), {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SkylineResearchBot/1.0; +https://skyline.ai)',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
      },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    throw new UpstreamError(`Page fetch failed: ${(err as Error).message}`)
  }
  if (!res.ok) throw new UpstreamError(`Page returned HTTP ${res.status}`)
  if (isPrivateHost(new URL(res.url).hostname)) throw new UpstreamError('Redirected to a private host')
  const contentType = res.headers.get('content-type') ?? ''
  if (contentType && !/text\/html|text\/plain|application\/xhtml/i.test(contentType)) {
    return { url: res.url, title: '', text: '', html: '', links: [], emails: [], phones: [], jsonLd: [] }
  }
  const raw = await res.text()
  return parsePageDocument(res.url, raw, opts)
}

export interface CrawlOptions {
  maxPages?: number
  maxChars?: number
}

/**
 * Crawls one company's own website: homepage plus contact-capable pages found
 * on it (contact, imprint/legal, about/team, locations). Only same-site pages
 * are fetched; failures on single pages are ignored.
 */
export async function crawlCompanySite(websiteUrl: string, opts: CrawlOptions = {}): Promise<PageDocument[]> {
  const maxPages = Math.max(1, Math.min(8, opts.maxPages ?? 5))
  const maxChars = opts.maxChars ?? 6000
  let start: URL
  try {
    start = new URL(websiteUrl)
  } catch {
    return []
  }
  if (!/^https?:$/.test(start.protocol)) return []
  const site = registrableDomain(start.hostname)
  if (!site) return []

  let home: PageDocument
  try {
    home = await fetchPageDocument(`${start.protocol}//${start.hostname}/`, { maxChars })
  } catch {
    return []
  }
  try {
    if (registrableDomain(new URL(home.url).hostname) !== site) return []
  } catch {
    return []
  }

  const results = new Map<string, PageDocument>([[home.url, home]])
  const homeKey = (() => {
    try {
      const u = new URL(home.url)
      return `${u.hostname}${u.pathname.replace(/\/+$/, '')}`
    } catch {
      return ''
    }
  })()
  const candidates = selectContactPages(home.url, home.links, maxPages - 1).filter((candidate) => {
    try {
      const u = new URL(candidate)
      return `${u.hostname}${u.pathname.replace(/\/+$/, '')}` !== homeKey
    } catch {
      return false
    }
  })

  const queue = [...candidates]
  const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift()
      if (!next) break
      if (results.size >= maxPages) break
      try {
        const doc = await fetchPageDocument(next, { maxChars })
        if (registrableDomain(new URL(doc.url).hostname) !== site) continue
        if (!doc.text && doc.emails.length === 0 && doc.phones.length === 0 && doc.jsonLd.length === 0) continue
        if (!results.has(doc.url)) results.set(doc.url, doc)
      } catch {
        continue
      }
    }
  })
  await Promise.all(workers)

  const ordered: PageDocument[] = [home]
  for (const candidate of candidates) {
    if (ordered.length >= maxPages) break
    const doc = results.get(candidate)
    if (doc && doc.url !== home.url) ordered.push(doc)
  }
  for (const doc of results.values()) {
    if (ordered.length >= maxPages) break
    if (doc.url !== home.url && !ordered.some((p) => p.url === doc.url)) ordered.push(doc)
  }
  return ordered.slice(0, maxPages)
}
