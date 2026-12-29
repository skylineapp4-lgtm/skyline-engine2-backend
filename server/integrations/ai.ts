import { getEnv } from '../config/env'
import { ConfigError, UpstreamError } from '../core/errors'

export interface AiMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface AiUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export interface AiResult<T> {
  data: T
  content: string
  model: string
  usage: AiUsage | null
}

function baseUrl(): string {
  return getEnv('AI_API_BASE_URL').replace(/\/+$/, '')
}

export function isAiConfigured(): boolean {
  return baseUrl() !== '' && getEnv('AI_API_KEY') !== ''
}

export function requireAi(): void {
  if (!isAiConfigured()) throw new ConfigError('AI gateway is not configured (AI_API_BASE_URL / AI_API_KEY)')
}

function parseUsage(raw: any): AiUsage | null {
  if (!raw || typeof raw !== 'object') return null
  return {
    promptTokens: typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined,
    completionTokens: typeof raw.completion_tokens === 'number' ? raw.completion_tokens : undefined,
    totalTokens: typeof raw.total_tokens === 'number' ? raw.total_tokens : undefined,
  }
}

async function postChat(body: Record<string, unknown>, timeoutMs: number): Promise<any> {
  requireAi()
  const res = await fetch(`${baseUrl()}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getEnv('AI_API_KEY')}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  if (!res.ok) {
    const err = new UpstreamError(
      `AI gateway returned HTTP ${res.status}: ${text.slice(0, 200)}`,
      { status: res.status },
    )
    ;(err as any).retryable = res.status === 429 || res.status >= 500
    ;(err as any).bodyText = text
    throw err
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new UpstreamError('AI gateway returned a non-JSON response')
  }
}

export async function aiChat(opts: {
  model: string
  messages: AiMessage[]
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  jsonMode?: boolean
}): Promise<{ content: string; model: string; usage: AiUsage | null }> {
  if (!opts.model) throw new ConfigError('No AI model is configured for this agent')
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.2,
    max_completion_tokens: opts.maxTokens ?? 1500,
  }
  if (opts.jsonMode) body.response_format = { type: 'json_object' }
  let response: any
  try {
    response = await postChat(body, opts.timeoutMs ?? 45_000)
  } catch (err) {
    // Some gateways reject response_format; retry once without it and keep JSON parsing strict.
    const bodyText = (err as any).bodyText as string | undefined
    if (opts.jsonMode && bodyText && /response_format|json_object/i.test(bodyText)) {
      delete body.response_format
      response = await postChat(body, opts.timeoutMs ?? 45_000)
    } else {
      throw err
    }
  }
  const content = response?.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) {
    throw new UpstreamError('AI gateway returned an empty response')
  }
  return { content, model: response?.model ?? opts.model, usage: parseUsage(response?.usage) }
}

export function extractJson<T>(content: string): T {
  const trimmed = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  try {
    return JSON.parse(trimmed) as T
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as T
      } catch {
        // fall through
      }
    }
    throw new UpstreamError('AI response was not valid JSON')
  }
}

export async function aiJson<T>(opts: {
  model: string
  system: string
  user: string
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
}): Promise<AiResult<T>> {
  const res = await aiChat({
    model: opts.model,
    messages: [
      { role: 'system', content: opts.system },
      { role: 'user', content: opts.user },
    ],
    temperature: opts.temperature,
    maxTokens: opts.maxTokens,
    timeoutMs: opts.timeoutMs,
    jsonMode: true,
  })
  return { data: extractJson<T>(res.content), content: res.content, model: res.model, usage: res.usage }
}

export async function aiPing(): Promise<{ ok: boolean; message: string; models: string[] }> {
  if (!isAiConfigured()) return { ok: false, message: 'AI gateway credentials are not configured', models: [] }
  try {
    const res = await fetch(`${baseUrl()}/models`, {
      headers: { Authorization: `Bearer ${getEnv('AI_API_KEY')}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return { ok: false, message: `Models endpoint returned HTTP ${res.status}`, models: [] }
    const body = (await res.json()) as { data?: { id?: string }[] }
    const models = Array.isArray(body.data) ? body.data.map((m) => m.id).filter((id): id is string => !!id) : []
    return { ok: true, message: `Gateway reachable, ${models.length} models visible`, models }
  } catch (err) {
    return { ok: false, message: `Gateway unreachable: ${(err as Error).message}`, models: [] }
  }
}
