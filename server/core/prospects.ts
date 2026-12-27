export interface EvidenceSource {
  url: string
  text: string
}

export interface ExtractedCandidate {
  companyName: string
  website: string
  industry: string | null
  city: string | null
  country: string | null
  description: string | null
  fitReason: string | null
  contactEmail: string | null
  sourceUrls: string[]
  evidence: { sourceUrl: string; snippet: string }[]
  missingFields: string[]
}

const SKIP_HOSTS = [
  'facebook.com',
  'linkedin.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'wikipedia.org',
  'reddit.com',
  'glassdoor.com',
  'indeed.com',
  'bloomberg.com',
  'crunchbase.com',
  'pinterest.com',
  'tiktok.com',
  'amazon.com',
  'google.com',
]

export function normalizeDomain(input: string): string {
  const raw = (input ?? '').trim().toLowerCase()
  if (!raw) return ''
  try {
    const withScheme = raw.startsWith('http') ? raw : `https://${raw}`
    const host = new URL(withScheme).hostname.toLowerCase()
    return host.replace(/^www\./, '')
  } catch {
    return ''
  }
}

export function isLikelyCompanyDomain(host: string): boolean {
  if (!host || !host.includes('.')) return false
  if (host.endsWith('.gov') || host.endsWith('.edu')) return false
  const skip = SKIP_HOSTS.filter((h) => host === h || host.endsWith(`.${h}`))
  // Allow a company's own LinkedIn/Glassdoor page only if nothing else; but we require an official website.
  return skip.length === 0
}

export function prospectDedupeKey(input: { domain?: string | null; companyName?: string | null; country?: string | null }): string {
  const domain = normalizeDomain(input.domain ?? '')
  if (domain) return `domain:${domain}`
  const name = (input.companyName ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const country = (input.country ?? '').toLowerCase().trim()
  return `name:${name}|${country}`
}

function squeeze(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

export function verifyEvidenceGrounding(
  candidate: ExtractedCandidate,
  sources: EvidenceSource[],
): { ok: boolean; issues: string[] } {
  const issues: string[] = []
  const byUrl = new Map(sources.map((s) => [s.url.trim(), s]))
  if (!candidate.sourceUrls?.length) issues.push('no_source_urls')
  const groundedSources = (candidate.sourceUrls ?? []).filter((u) => byUrl.has(u))
  if ((candidate.sourceUrls ?? []).length > 0 && groundedSources.length === 0) {
    issues.push('source_urls_not_in_retrieved_set')
  }
  if (!candidate.evidence?.length) issues.push('no_evidence_snippets')
  let groundedSnippets = 0
  for (const ev of candidate.evidence ?? []) {
    const src = byUrl.get(ev.sourceUrl?.trim())
    if (!src || !ev.snippet) continue
    const haystack = squeeze(src.text)
    const needle = squeeze(ev.snippet)
    if (needle.length >= 12 && haystack.includes(needle)) groundedSnippets += 1
  }
  if ((candidate.evidence ?? []).length > 0 && groundedSnippets === 0) issues.push('evidence_not_grounded_in_sources')
  const domain = normalizeDomain(candidate.website)
  if (!domain) issues.push('missing_website')
  if (candidate.contactEmail) {
    const emailPresent = sources.some((s) => s.text.toLowerCase().includes(candidate.contactEmail!.toLowerCase()))
    if (!emailPresent) issues.push('contact_email_not_grounded')
  }
  if (!candidate.companyName || candidate.companyName.trim().length < 2) issues.push('missing_company_name')
  return { ok: issues.length === 0, issues }
}

export function qualificationScore(candidate: ExtractedCandidate, target: { industries?: string[]; countries?: string[] }): number {
  let score = 20
  if (candidate.description) score += 15
  if (candidate.industry) score += 10
  if (candidate.city || candidate.country) score += 10
  if (candidate.evidence?.length) score += 15
  if (candidate.contactEmail) score += 10
  if (candidate.fitReason) score += 10
  const industry = (candidate.industry ?? '').toLowerCase()
  if (target.industries?.some((i) => industry.includes(i.toLowerCase()))) score += 10
  const haystack = `${candidate.country ?? ''} ${candidate.city ?? ''}`.toLowerCase()
  if (target.countries?.some((c) => haystack.includes(c.toLowerCase()))) score += 10
  return Math.min(score, 100)
}

export function inferMissingFields(candidate: ExtractedCandidate): string[] {
  const missing: string[] = []
  if (!candidate.industry) missing.push('industry')
  if (!candidate.city) missing.push('city')
  if (!candidate.country) missing.push('country')
  if (!candidate.description) missing.push('description')
  if (!candidate.contactEmail) missing.push('contactEmail')
  // Employee count, revenue and decision makers are never inferred.
  return missing
}

/** Strict subset of domain logic used to reject fabricated candidates. */
export function sanitizeCandidate(raw: Partial<ExtractedCandidate>): ExtractedCandidate {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const website = str(raw.website) ?? ''
  const domain = normalizeDomain(website)
  return {
    companyName: str(raw.companyName) ?? '',
    website: domain ? `https://${domain}` : '',
    industry: str(raw.industry),
    city: str(raw.city),
    country: str(raw.country),
    description: str(raw.description)?.slice(0, 600) ?? null,
    fitReason: str(raw.fitReason)?.slice(0, 400) ?? null,
    contactEmail: str(raw.contactEmail)?.toLowerCase() ?? null,
    sourceUrls: Array.isArray(raw.sourceUrls) ? raw.sourceUrls.filter((u): u is string => typeof u === 'string') : [],
    evidence: Array.isArray(raw.evidence)
      ? raw.evidence
          .filter((e): e is { sourceUrl: string; snippet: string } => !!e && typeof e.sourceUrl === 'string' && typeof e.snippet === 'string')
          .map((e) => ({ sourceUrl: e.sourceUrl, snippet: e.snippet.slice(0, 500) }))
      : [],
    missingFields: [],
  }
}
