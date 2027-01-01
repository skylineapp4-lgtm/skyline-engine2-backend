/**
 * Deterministic rules for contact discovery and outreach readiness.
 *
 * A prospect may enter outreach only when its own website publishes:
 * a named contact person with a role, a work email address and a phone
 * number. WhatsApp is stored when the site lists it. Every value must be
 * present on the company's own website and pass format validation.
 */

export interface ContactRecord {
  name: string
  role: string | null
  email: string | null
  phone: string | null
  whatsapp: string | null
  sourceUrl: string | null
  evidence: string | null
}

export interface ContactFields {
  contactEmail?: string | null
  contactPhone?: string | null
  contactName?: string | null
  contactRole?: string | null
}

export const CONTACT_REQUIREMENT_LABELS: Record<string, string> = {
  contactEmail: 'verified work email',
  contactPhone: 'phone number',
  contactName: 'named contact person',
  contactRole: 'role of the contact person',
}

export const CONTACT_REQUIREMENT_FIELDS = ['contactEmail', 'contactPhone', 'contactName', 'contactRole'] as const

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'ac.uk', 'gov.uk', 'nhs.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'co.nz', 'net.nz', 'org.nz', 'govt.nz',
  'co.za', 'org.za', 'net.za', 'com.ng', 'org.ng', 'net.ng', 'edu.ng', 'gov.ng', 'co.ke', 'or.ke',
  'com.gh', 'org.gh', 'com.eg', 'com.ma', 'co.tz', 'co.ug', 'co.zw', 'co.zm', 'co.bw', 'co.mu',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'com.hk', 'edu.hk',
  'com.tw', 'com.sg', 'com.my', 'com.ph', 'co.id', 'co.th', 'com.vn', 'com.pk', 'com.bd', 'co.in',
  'net.in', 'org.in', 'com.br', 'net.br', 'org.br', 'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.ve',
  'com.tr', 'com.ua', 'com.pl', 'com.ru', 'co.il', 'com.sa', 'com.ae', 'co.ae', 'com.qa', 'com.kw',
  'com.om', 'com.bh', 'com.jo', 'com.lb', 'com.cy', 'com.gr', 'com.pt', 'com.es', 'com.uy', 'com.py',
  'com.bo', 'com.ec', 'com.gt', 'com.do', 'com.pr', 'com.bz', 'co.cr', 'com.sv', 'com.ni', 'com.pa',
])

export function registrableDomain(hostname: string): string {
  const host = (hostname ?? '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const lastTwo = parts.slice(-2).join('.')
  if (TWO_PART_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.')
  return lastTwo
}

export function isSameSiteUrl(url: string, siteDomain: string): boolean {
  try {
    const parsed = new URL(url)
    if (!/^https?:$/.test(parsed.protocol)) return false
    const site = registrableDomain(siteDomain)
    if (!site) return false
    return registrableDomain(parsed.hostname) === site
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------

const EMAIL_PATTERN = '[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,24}'
const EMAIL_EXACT = new RegExp(`^${EMAIL_PATTERN}$`, 'i')

const BLOCKED_EMAIL_TLDS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'css', 'js', 'mjs', 'cjs', 'ts',
  'json', 'xml', 'php', 'html', 'htm', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip',
  'gz', 'rar', 'mp3', 'mp4', 'webm', 'mov', 'woff', 'woff2', 'ttf', 'eot', 'map', 'min',
])

const BLOCKED_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'domain.com', 'yourdomain.com', 'mydomain.com',
  'email.com', 'test.com', 'sample.com', 'sentry.io', 'wixpress.com', 'wix.com', 'cloudflare.com',
  'godaddy.com', 'squarespace.com', 'wordpress.com', 'wordpress.org', 'schema.org', 'w3.org',
])

export const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.fr', 'yahoo.de', 'yahoo.es',
  'yahoo.it', 'yahoo.com.au', 'yahoo.co.in', 'ymail.com', 'outlook.com', 'outlook.de', 'hotmail.com',
  'hotmail.co.uk', 'hotmail.de', 'hotmail.fr', 'live.com', 'live.co.uk', 'msn.com', 'icloud.com',
  'me.com', 'mac.com', 'aol.com', 'protonmail.com', 'proton.me', 'pm.me', 'gmx.de', 'gmx.net',
  'gmx.com', 'gmx.at', 'gmx.ch', 'web.de', 't-online.de', 'freenet.de', 'mail.com', 'email.de',
  'zoho.com', 'yandex.ru', 'yandex.com', 'mail.ru', 'inbox.com', 'qq.com', '163.com', '126.com',
  'naver.com', 'hanmail.net', 'daum.net', 'libero.it', 'virgilio.it', 'alice.it', 'tin.it',
  'orange.fr', 'free.fr', 'laposte.net', 'wanadoo.fr', 'sfr.fr', 'bluewin.ch', 'sunrise.ch',
  'comcast.net', 'verizon.net', 'sbcglobal.net', 'att.net', 'btinternet.com', 'sky.com',
  'virginmedia.com', 'ntlworld.com', 'bigpond.com', 'shaw.ca', 'rogers.com',
])

/** Returns a lowercase, validated address or null. Never fabricates characters. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (!value) return null
  value = value.replace(/^mailto:/i, '').split('?')[0]
  value = value.replace(/^[<("']+|[>)",'.]+$/g, '').trim().toLowerCase()
  if (!value || value.length > 254) return null
  if (!EMAIL_EXACT.test(value)) return null
  const [local, domain] = value.split('@')
  if (!local || !domain || local.length > 64) return null
  if (local.includes('..') || local.startsWith('.') || local.endsWith('.')) return null
  if (BLOCKED_EMAIL_DOMAINS.has(domain)) return null
  const tld = domain.split('.').pop() ?? ''
  if (BLOCKED_EMAIL_TLDS.has(tld)) return null
  return value
}

export function extractEmailsFromText(text: string): string[] {
  const haystack = text ?? ''
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of haystack.matchAll(new RegExp(EMAIL_PATTERN, 'gi'))) {
    const email = normalizeEmail(match[0])
    if (email && !seen.has(email)) {
      seen.add(email)
      found.push(email)
    }
  }
  return found
}

const OBFUSCATED_EMAIL_RE =
  /([a-z0-9][a-z0-9._%+-]{0,63})\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})\s*([a-z0-9-]+(?:\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\}|\[\s*\.\s*\]|\(\s*\.\s*\))\s*[a-z0-9-]+)+)/gi

/** Finds addresses written like "info [at] acme [dot] de". Returns the address and the verbatim text. */
export function extractObfuscatedEmails(text: string): { email: string; raw: string }[] {
  const haystack = text ?? ''
  const results: { email: string; raw: string }[] = []
  const seen = new Set<string>()
  for (const match of haystack.matchAll(OBFUSCATED_EMAIL_RE)) {
    const domainPart = match[2]
      .replace(/\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\}|\[\s*\.\s*\]|\(\s*\.\s*\))\s*/gi, '.')
      .replace(/\s+/g, '')
    const email = normalizeEmail(`${match[1]}@${domainPart}`)
    if (email && !seen.has(email)) {
      seen.add(email)
      results.push({ email, raw: match[0].trim() })
    }
  }
  return results
}

/**
 * An email published on the company's own website counts as a work email when
 * it uses the company domain or a free-mail domain. Third-party addresses
 * (agencies, widgets, directories) are ignored.
 */
export function emailBelongsToCompany(email: string, siteDomain: string): 'organization_domain' | 'freemail' | null {
  const normalized = normalizeEmail(email)
  if (!normalized) return null
  const domain = normalized.split('@')[1]
  const site = registrableDomain(siteDomain)
  if (site && registrableDomain(domain) === site) return 'organization_domain'
  if (FREE_MAIL_DOMAINS.has(domain)) return 'freemail'
  return null
}

// ---------------------------------------------------------------------------
// Phone numbers
// ---------------------------------------------------------------------------

export interface PhoneMatch {
  raw: string
  index: number
  kindHint: 'mobile' | 'landline' | null
  whatsapp: boolean
}

interface CountryDialEntry {
  name: string
  code: string
  aliases: string[]
}

export const COUNTRY_DIAL_CODES: CountryDialEntry[] = [
  { name: 'United Kingdom', code: '44', aliases: ['uk', 'gb', 'great britain', 'england', 'scotland', 'wales'] },
  { name: 'Ireland', code: '353', aliases: ['eire'] },
  { name: 'Germany', code: '49', aliases: ['deutschland'] },
  { name: 'Austria', code: '43', aliases: ['österreich', 'osterreich'] },
  { name: 'Switzerland', code: '41', aliases: ['schweiz', 'suisse'] },
  { name: 'France', code: '33', aliases: [] },
  { name: 'Netherlands', code: '31', aliases: ['nederland', 'holland'] },
  { name: 'Belgium', code: '32', aliases: ['belgië', 'belgique'] },
  { name: 'Luxembourg', code: '352', aliases: [] },
  { name: 'Spain', code: '34', aliases: ['españa', 'espana'] },
  { name: 'Portugal', code: '351', aliases: [] },
  { name: 'Italy', code: '39', aliases: ['italia'] },
  { name: 'Greece', code: '30', aliases: [] },
  { name: 'Poland', code: '48', aliases: ['polska'] },
  { name: 'Czechia', code: '420', aliases: ['czech republic'] },
  { name: 'Slovakia', code: '421', aliases: [] },
  { name: 'Hungary', code: '36', aliases: [] },
  { name: 'Romania', code: '40', aliases: [] },
  { name: 'Bulgaria', code: '359', aliases: [] },
  { name: 'Croatia', code: '385', aliases: [] },
  { name: 'Slovenia', code: '386', aliases: [] },
  { name: 'Serbia', code: '381', aliases: [] },
  { name: 'Denmark', code: '45', aliases: [] },
  { name: 'Sweden', code: '46', aliases: [] },
  { name: 'Norway', code: '47', aliases: [] },
  { name: 'Finland', code: '358', aliases: [] },
  { name: 'Iceland', code: '354', aliases: [] },
  { name: 'Estonia', code: '372', aliases: [] },
  { name: 'Latvia', code: '371', aliases: [] },
  { name: 'Lithuania', code: '370', aliases: [] },
  { name: 'Ukraine', code: '380', aliases: [] },
  { name: 'Russia', code: '7', aliases: ['russian federation'] },
  { name: 'Turkey', code: '90', aliases: ['türkiye', 'turkiye'] },
  { name: 'Cyprus', code: '357', aliases: [] },
  { name: 'Malta', code: '356', aliases: [] },
  { name: 'United States', code: '1', aliases: ['usa', 'u.s.', 'u.s.a.', 'america'] },
  { name: 'Canada', code: '1', aliases: [] },
  { name: 'Mexico', code: '52', aliases: ['méxico'] },
  { name: 'Brazil', code: '55', aliases: ['brasil'] },
  { name: 'Argentina', code: '54', aliases: [] },
  { name: 'Chile', code: '56', aliases: [] },
  { name: 'Colombia', code: '57', aliases: [] },
  { name: 'Peru', code: '51', aliases: ['perú'] },
  { name: 'Venezuela', code: '58', aliases: [] },
  { name: 'Ecuador', code: '593', aliases: [] },
  { name: 'Uruguay', code: '598', aliases: [] },
  { name: 'Paraguay', code: '595', aliases: [] },
  { name: 'Bolivia', code: '591', aliases: [] },
  { name: 'Nigeria', code: '234', aliases: [] },
  { name: 'Ghana', code: '233', aliases: [] },
  { name: 'Kenya', code: '254', aliases: [] },
  { name: 'South Africa', code: '27', aliases: ['rsa'] },
  { name: 'Egypt', code: '20', aliases: [] },
  { name: 'Morocco', code: '212', aliases: ['maroc'] },
  { name: 'Algeria', code: '213', aliases: [] },
  { name: 'Tunisia', code: '216', aliases: [] },
  { name: 'Ethiopia', code: '251', aliases: [] },
  { name: 'Tanzania', code: '255', aliases: [] },
  { name: 'Uganda', code: '256', aliases: [] },
  { name: 'Rwanda', code: '250', aliases: [] },
  { name: 'Cameroon', code: '237', aliases: [] },
  { name: "Côte d'Ivoire", code: '225', aliases: ['ivory coast', "cote d'ivoire"] },
  { name: 'Senegal', code: '221', aliases: [] },
  { name: 'Zimbabwe', code: '263', aliases: [] },
  { name: 'Zambia', code: '260', aliases: [] },
  { name: 'Mozambique', code: '258', aliases: [] },
  { name: 'Angola', code: '244', aliases: [] },
  { name: 'Botswana', code: '267', aliases: [] },
  { name: 'Namibia', code: '264', aliases: [] },
  { name: 'Mauritius', code: '230', aliases: [] },
  { name: 'United Arab Emirates', code: '971', aliases: ['uae', 'dubai', 'abu dhabi'] },
  { name: 'Saudi Arabia', code: '966', aliases: ['ksa'] },
  { name: 'Qatar', code: '974', aliases: [] },
  { name: 'Kuwait', code: '965', aliases: [] },
  { name: 'Bahrain', code: '973', aliases: [] },
  { name: 'Oman', code: '968', aliases: [] },
  { name: 'Israel', code: '972', aliases: [] },
  { name: 'Jordan', code: '962', aliases: [] },
  { name: 'Lebanon', code: '961', aliases: [] },
  { name: 'Iraq', code: '964', aliases: [] },
  { name: 'Iran', code: '98', aliases: [] },
  { name: 'Pakistan', code: '92', aliases: [] },
  { name: 'India', code: '91', aliases: [] },
  { name: 'Bangladesh', code: '880', aliases: [] },
  { name: 'Sri Lanka', code: '94', aliases: [] },
  { name: 'Nepal', code: '977', aliases: [] },
  { name: 'China', code: '86', aliases: [] },
  { name: 'Hong Kong', code: '852', aliases: [] },
  { name: 'Taiwan', code: '886', aliases: [] },
  { name: 'Japan', code: '81', aliases: [] },
  { name: 'South Korea', code: '82', aliases: ['korea', 'republic of korea'] },
  { name: 'Singapore', code: '65', aliases: [] },
  { name: 'Malaysia', code: '60', aliases: [] },
  { name: 'Indonesia', code: '62', aliases: [] },
  { name: 'Thailand', code: '66', aliases: [] },
  { name: 'Vietnam', code: '84', aliases: ['viet nam'] },
  { name: 'Philippines', code: '63', aliases: [] },
  { name: 'Australia', code: '61', aliases: [] },
  { name: 'New Zealand', code: '64', aliases: [] },
]

// Countries where a leading 0 is part of the national number instead of a trunk prefix.
const KEEP_LEADING_ZERO = new Set(['1', '39', '7'])

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function resolveCountryHint(hints: string[]): { name: string; code: string } | null {
  for (const hint of hints ?? []) {
    const text = (hint ?? '').toLowerCase().trim()
    if (!text) continue
    for (const entry of COUNTRY_DIAL_CODES) {
      const names = [entry.name.toLowerCase(), ...entry.aliases.map((a) => a.toLowerCase())]
      const matched = names.some((name) => {
        if (!name) return false
        if (name.length <= 3) return new RegExp(`(^|[^a-z])${escapeRegex(name)}([^a-z]|$)`).test(text)
        return text.includes(name)
      })
      if (matched) return { name: entry.name, code: entry.code }
    }
  }
  return null
}

const DIAL_CODES_LONGEST_FIRST = Array.from(
  new Map(COUNTRY_DIAL_CODES.map((c) => [c.code, c.name])).entries(),
).sort((a, b) => b[0].length - a[0].length)

export function countryFromDialCode(e164: string): string | null {
  const digits = (e164 ?? '').replace(/^\+/, '').replace(/\D/g, '')
  if (!digits) return null
  for (const [code, name] of DIAL_CODES_LONGEST_FIRST) {
    if (digits.startsWith(code)) return name
  }
  return null
}

export function isValidE164(value: unknown): value is string {
  return typeof value === 'string' && /^\+[1-9]\d{7,14}$/.test(value.trim())
}

export function digitsOnly(value: string): string {
  return (value ?? '').replace(/\D+/g, '')
}

/**
 * Normalises a published phone number to E.164. International numbers carry
 * their own country code; national numbers are converted using the target
 * geographies / company country and rejected when no country is known.
 */
export function normalizePhone(raw: unknown, countryHints: string[] = []): { e164: string | null; country: string | null; valid: boolean } {
  if (typeof raw !== 'string') return { e164: null, country: null, valid: false }
  let cleaned = raw.trim().replace(/^tel:/i, '').split('?')[0].trim()
  if (!cleaned) return { e164: null, country: null, valid: false }
  const international = cleaned.startsWith('+') || cleaned.startsWith('00')
  if (international) cleaned = cleaned.replace(/\(\s*0\s*\)/g, '')
  let digits = digitsOnly(cleaned)
  if (cleaned.startsWith('00')) digits = digits.replace(/^00/, '')

  if (international) {
    if (digits.startsWith('0')) digits = digits.replace(/^0+/, '')
    if (digits.length < 8 || digits.length > 15) return { e164: null, country: null, valid: false }
    const e164 = `+${digits}`
    return { e164, country: countryFromDialCode(e164), valid: true }
  }

  const hint = resolveCountryHint(countryHints)
  if (!hint) return { e164: null, country: null, valid: false }
  let national = digits
  if (!KEEP_LEADING_ZERO.has(hint.code)) {
    if (national.startsWith('0')) national = national.replace(/^0+/, '')
  }
  if (!national || national.startsWith('0')) return { e164: null, country: null, valid: false }
  const full = `${hint.code}${national}`
  if (full.length < 8 || full.length > 15) return { e164: null, country: null, valid: false }
  return { e164: `+${full}`, country: hint.name, valid: true }
}

const PHONE_KEYWORD_RE = new RegExp(
  '\\b(telephone|telefon|telefone|teléfono|telefono|tél|phone|whatsapp|whats app|mobile|mobil|handy|cell|call us|call|office|kontakt|zentrale|switchboard|tel|fon|mob)\\b' +
    '\\s*(?:number|no\\.?|nr\\.?)?\\s*[:.\\-\\s]{0,4}(\\+?\\(?\\d[\\d\\s().\\/\\-]{5,22}\\d)',
  'gi',
)
const INTERNATIONAL_PHONE_RE = /(?:^|[^\w+])(\+\d[\d\s().\-]{5,22}\d)(?!\w)/g

function trimPhoneRaw(value: string): string {
  return value.replace(/^[\s(\-./]+/, '').replace(/[\s(\-./]+$/, '').replace(/\s+/g, ' ').trim()
}

function validDigitCount(raw: string): boolean {
  const digits = digitsOnly(raw).length
  return digits >= 8 && digits <= 15
}

/** Finds phone-like values in visible text. Fax numbers are ignored. */
export function extractPhoneCandidates(text: string): PhoneMatch[] {
  const haystack = text ?? ''
  const results: PhoneMatch[] = []
  const ranges: { start: number; end: number }[] = []

  for (const match of haystack.matchAll(PHONE_KEYWORD_RE)) {
    const keyword = match[1].toLowerCase()
    const raw = trimPhoneRaw(match[2])
    if (!validDigitCount(raw)) continue
    const matchIndex = match.index ?? 0
    const valueIndex = matchIndex + match[0].lastIndexOf(match[2])
    const end = valueIndex + match[2].length
    if (ranges.some((r) => valueIndex < r.end && end > r.start)) continue
    ranges.push({ start: valueIndex, end })
    const whatsapp = keyword === 'whatsapp' || keyword === 'whats app'
    const kindHint: PhoneMatch['kindHint'] = whatsapp || ['mobile', 'mobil', 'handy', 'cell', 'mob'].includes(keyword) ? 'mobile' : 'landline'
    results.push({ raw, index: valueIndex, kindHint, whatsapp })
  }

  for (const match of haystack.matchAll(INTERNATIONAL_PHONE_RE)) {
    const raw = trimPhoneRaw(match[1])
    if (!validDigitCount(raw)) continue
    const valueIndex = (match.index ?? 0) + match[0].indexOf(match[1])
    const end = valueIndex + match[1].length
    if (ranges.some((r) => valueIndex < r.end && end > r.start)) continue
    const before = haystack.slice(Math.max(0, valueIndex - 24), valueIndex).toLowerCase()
    if (/\bfax\b|\btelefax\b/.test(before)) continue
    ranges.push({ start: valueIndex, end })
    results.push({ raw, index: valueIndex, kindHint: null, whatsapp: false })
  }

  return results.sort((a, b) => a.index - b.index)
}

// ---------------------------------------------------------------------------
// Company-site pages
// ---------------------------------------------------------------------------

const CONTACT_PAGE_RULES: { pattern: RegExp; score: number }[] = [
  {
    pattern: /(^|[/._-])(contact|contacts|contact-us|contactus|contactez|kontakt|kontakte|kontak|contacto|contatti|contato|contattaci|get-in-touch|getintouch|reach-us|write-to-us|anfrage)([/._-]|$)/i,
    score: 100,
  },
  { pattern: /(impressum|imprint|legal-notice|mentions-legales|aviso-legal|site-notice|disclaimer)/i, score: 80 },
  { pattern: /(^|[/._-])(legal|mentions-legale)([/._-]|$)/i, score: 60 },
  {
    pattern: /(team|our-team|people|staff|leadership|management|directors|founders|about|about-us|aboutus|company|who-we-are|ueber-uns|uber-uns|über-uns|unternehmen|empresa|nosotros|chi-siamo|quienes-somos)([/._-]|$)/i,
    score: 60,
  },
  { pattern: /(locations?|offices?|branches|standort|standorte|filialen|find-us|findus|showroom|niederlassung)([/._-]|$)/i, score: 40 },
  { pattern: /(^|[/._-])(support|help|customer-service|kundenservice|service|faq)([/._-]|$)/i, score: 20 },
]

const SKIP_PAGE_PATH =
  /(^|\/)(login|log-in|signin|sign-in|signup|sign-up|register|account|my-account|cart|basket|checkout|wp-admin|wp-login|wp-json|feed|privacy|privacy-policy|datenschutz|datenschutzerklaerung|cookie|cookies|cookie-policy|terms|terms-and-conditions|agb|imprint-cookie)(\/|$)/i

const SKIP_PAGE_FILE = /\.(pdf|docx?|xlsx?|pptx?|zip|rar|jpe?g|png|gif|webp|svg|ico|mp4|mp3|wav|css|js|xml)(?:$|\?)/i

/**
 * Picks contact-capable pages (contact, imprint, team/about, locations) from a
 * homepage's links. Only pages on the same website are returned.
 */
export function selectContactPages(baseUrl: string, links: string[], max = 4): string[] {
  let base: URL
  try {
    base = new URL(baseUrl)
  } catch {
    return []
  }
  const site = registrableDomain(base.hostname)
  if (!site) return []
  const seen = new Set<string>()
  const scored: { url: string; score: number; path: string }[] = []

  for (const raw of links ?? []) {
    let parsed: URL
    try {
      parsed = new URL(raw, base)
    } catch {
      continue
    }
    if (!/^https?:$/.test(parsed.protocol)) continue
    if (registrableDomain(parsed.hostname) !== site) continue
    const protocol = base.protocol === 'https:' && parsed.protocol === 'http:' ? 'https:' : parsed.protocol
    const path = `${parsed.pathname}${parsed.search}`.replace(/\/+$/, '') || '/'
    if (path === '/') continue
    if (SKIP_PAGE_PATH.test(parsed.pathname)) continue
    if (SKIP_PAGE_FILE.test(parsed.pathname)) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    const haystack = `${parsed.pathname}${parsed.search}`.toLowerCase()
    const score = CONTACT_PAGE_RULES.reduce((best, rule) => (rule.pattern.test(haystack) ? Math.max(best, rule.score) : best), 0)
    if (score <= 0) continue
    seen.add(key)
    scored.push({ url: `${protocol}//${parsed.host}${parsed.pathname}${parsed.search}`, score, path })
  }

  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
  return scored.slice(0, Math.max(0, max)).map((item) => item.url)
}

// ---------------------------------------------------------------------------
// Grounding and readiness
// ---------------------------------------------------------------------------

export function squeezeText(value: string): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** True when the needle appears verbatim (modulo punctuation/case) in the haystack. */
export function textContains(
  haystack: string,
  needle: string,
  opts: { minLen?: number; allowDigits?: boolean } = {},
): boolean {
  const needleSqueezed = squeezeText(needle)
  if (!needleSqueezed) return false
  const minLen = opts.minLen ?? 8
  if (needleSqueezed.length >= minLen && squeezeText(haystack).includes(needleSqueezed)) return true
  if (opts.allowDigits) {
    const digits = digitsOnly(needle)
    if (digits.length >= 8 && digitsOnly(haystack).includes(digits)) return true
  }
  return false
}

const SENIOR_ROLE_RE =
  /\b(owner|co-?owner|founder|co-?founder|ceo|chief executive|managing director|managing partner|general manager|president|principal|proprietor|partner|geschäftsführer(?:in)?|geschaeftsfuehrer(?:in)?|inhaber(?:in)?|direktor(?:in)?|direttore|directeur|directrice|gérant|gerant|gerente|directora|titolare|amministratore|eigenaar|oprichter|założyciel|prezes|właściciel|wlaściciel|wykonawczy)\b/i
const MID_ROLE_RE =
  /\b(director|directora|head of|head|lead|manager|leiter(?:in)?|verantwortlich(?:e|er)?|responsable|jefe|jefa|coo|cto|cfo|cmo|cio|vp|vice president|chief|supervisor|coordinator|koordinator)\b/i

export function roleSeniority(role: string | null | undefined): number {
  const value = (role ?? '').trim()
  if (!value) return 0
  if (SENIOR_ROLE_RE.test(value)) return 3
  if (MID_ROLE_RE.test(value)) return 2
  return 1
}

export function scoreContact(contact: ContactRecord): number {
  return (
    roleSeniority(contact.role) * 4 +
    (contact.name?.trim() ? 2 : 0) +
    (contact.email ? 6 : 0) +
    (contact.phone ? 3 : 0) +
    (contact.whatsapp ? 1 : 0)
  )
}

/** Chooses the best named contact, preferring a stated role and higher seniority. */
export function pickPrimaryContact(contacts: ContactRecord[]): ContactRecord | null {
  const named = (contacts ?? []).filter((c) => c && c.name && c.name.trim())
  if (named.length === 0) return null
  const withRole = named.filter((c) => c.role && c.role.trim())
  const pool = withRole.length > 0 ? withRole : named
  return [...pool].sort((a, b) => scoreContact(b) - scoreContact(a))[0] ?? null
}

/** Outreach gate: verified work email, phone, named contact person and role. */
export function contactReadiness(contact: ContactFields): { ready: boolean; missing: string[] } {
  const missing: string[] = []
  if (!normalizeEmail(contact.contactEmail)) missing.push('contactEmail')
  if (!isValidE164(contact.contactPhone)) missing.push('contactPhone')
  if (!contact.contactName || !String(contact.contactName).trim()) missing.push('contactName')
  if (!contact.contactRole || !String(contact.contactRole).trim()) missing.push('contactRole')
  return { ready: missing.length === 0, missing }
}

export function requirementLabels(missing: string[]): string {
  return missing.map((field) => CONTACT_REQUIREMENT_LABELS[field] ?? field).join(', ')
}
