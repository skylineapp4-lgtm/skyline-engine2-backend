import { getEnv } from '../config/env'
import { ConfigError, UpstreamError } from '../core/errors'
import { stripHtml } from '../core/communication'

export interface SearchResult {
  title: string
  url: string
  content: string
}

export function isSearxngConfigured(): boolean {
  return getEnv('SEARXNG_BASE_URL') !== ''
}

function searxngBase(): string {
  const base = getEnv('SEARXNG_BASE_URL').replace(/\/+$/, '')
  if (!base) throw new ConfigError('SearXNG is not configured (SEARXNG_BASE_URL)')
  return base
}

export async function searxngSearch(query: string, limit = 8): Promise<SearchResult[]> {
  const params = new URLSearchParams({
    q: query,
    format: 'json',
    language: 'en',
    safesearch: '1',
  })
  let res: Response
  try {
    res = await fetch(`${searxngBase()}/search?${params.toString()}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'SkylineAI-Research/1.0' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new UpstreamError(`SearXNG request failed: ${(err as Error).message}`)
  }
  if (!res.ok) throw new UpstreamError(`SearXNG returned HTTP ${res.status}`)
  const body = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] }
  const results = Array.isArray(body.results) ? body.results : []
  return results
    .filter((r) => typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
    .slice(0, limit)
    .map((r) => ({ title: (r.title ?? '').replace(/\s+/g, ' ').trim(), url: r.url!, content: (r.content ?? '').trim() }))
}

export async function searxngPing(): Promise<{ ok: boolean; message: string }> {
  if (!isSearxngConfigured()) return { ok: false, message: 'SearXNG base URL is not configured' }
  try {
    const results = await searxngSearch('skyline test', 1)
    return { ok: true, message: `SearXNG reachable (${results.length} result for sample query)` }
  } catch (err) {
    return { ok: false, message: `SearXNG check failed: ${(err as Error).message}` }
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

/** Fetches public page text for grounding. Rejects private hosts and oversized bodies. */
export async function fetchPageText(url: string, maxChars = 6000): Promise<{ url: string; text: string }> {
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
  if (contentType && !/text\/html|text\/plain|application\/xhtml/i.test(contentType)) return { url: res.url, text: '' }
  const raw = await res.text()
  const text = stripHtml(raw.slice(0, 400_000)).slice(0, maxChars)
  return { url: res.url, text }
}
