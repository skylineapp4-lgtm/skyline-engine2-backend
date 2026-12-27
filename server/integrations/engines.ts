import { getEnv } from '../config/env'
import { ConfigError, UpstreamError } from '../core/errors'

export type EngineId = 'engine3' | 'engine4'

export interface EngineConfig {
  id: EngineId
  label: string
  url: string
  key: string
  startPath: string
  statusPath: string
  healthPath: string
}

export function engine3Config(): EngineConfig {
  return {
    id: 'engine3',
    label: 'Engine 3 (research)',
    url: getEnv('ENGINE_3_API_URL').replace(/\/+$/, ''),
    key: getEnv('ENGINE_3_API_KEY'),
    startPath: getEnv('ENGINE_3_START_PATH', '/jobs'),
    statusPath: getEnv('ENGINE_3_STATUS_PATH', '/jobs/{jobId}'),
    healthPath: getEnv('ENGINE_3_HEALTH_PATH', '/health'),
  }
}

export function engine4Config(): EngineConfig {
  return {
    id: 'engine4',
    label: 'Engine 4 (report)',
    url: getEnv('ENGINE_4_API_URL').replace(/\/+$/, ''),
    key: getEnv('ENGINE_4_API_KEY'),
    startPath: getEnv('ENGINE_4_START_PATH', '/reports'),
    statusPath: getEnv('ENGINE_4_STATUS_PATH', '/reports/{jobId}'),
    healthPath: getEnv('ENGINE_4_HEALTH_PATH', '/health'),
  }
}

export function isEngineConfigured(cfg: EngineConfig): boolean {
  return cfg.url !== '' && cfg.key !== ''
}

export function isEngine3Configured(): boolean {
  return isEngineConfigured(engine3Config())
}

export function isEngine4Configured(): boolean {
  return isEngineConfigured(engine4Config())
}

async function engineFetch(cfg: EngineConfig, path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<any> {
  if (!isEngineConfigured(cfg)) throw new ConfigError(`${cfg.label} is not configured`)
  const url = `${cfg.url}${path.startsWith('/') ? path : `/${path}`}`
  let res: Response
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${cfg.key}`,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new UpstreamError(`${cfg.label} request failed: ${(err as Error).message}`)
  }
  const text = await res.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  if (!res.ok) {
    const error = new UpstreamError(`${cfg.label} returned HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status })
    ;(error as any).retryable = res.status === 429 || res.status >= 500
    throw error
  }
  return body
}

const STATUS_MAP: Record<string, 'queued' | 'running' | 'completed' | 'failed'> = {
  queued: 'queued',
  pending: 'queued',
  submitted: 'queued',
  accepted: 'queued',
  created: 'queued',
  processing: 'running',
  running: 'running',
  in_progress: 'running',
  inprogress: 'running',
  completed: 'completed',
  complete: 'completed',
  succeeded: 'completed',
  success: 'completed',
  done: 'completed',
  finished: 'completed',
  partial: 'completed',
  failed: 'failed',
  error: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
  rejected: 'failed',
}

export function mapEngineStatus(raw: unknown): 'queued' | 'running' | 'completed' | 'failed' {
  const key = String(raw ?? '').toLowerCase().trim()
  return STATUS_MAP[key] ?? 'running'
}

function dig(obj: any, paths: string[]): any {
  if (!obj || typeof obj !== 'object') return undefined
  for (const path of paths) {
    let cur: any = obj
    for (const part of path.split('.')) {
      if (cur === null || cur === undefined) break
      cur = cur[part]
    }
    if (cur !== undefined && cur !== null && cur !== '') return cur
  }
  return undefined
}

export async function engineHealth(cfg: EngineConfig): Promise<{ ok: boolean; message: string }> {
  if (!isEngineConfigured(cfg)) return { ok: false, message: `${cfg.label} is not configured` }
  try {
    await engineFetch(cfg, cfg.healthPath, { method: 'GET' }, 12_000)
    return { ok: true, message: `${cfg.label} health endpoint responded OK` }
  } catch (err) {
    return { ok: false, message: `${cfg.label} health check failed: ${(err as Error).message}` }
  }
}

export async function engineStart(cfg: EngineConfig, payload: Record<string, unknown>): Promise<{ jobId: string }> {
  const body = await engineFetch(cfg, cfg.startPath, { method: 'POST', body: JSON.stringify(payload) })
  const jobId = dig(body, ['jobId', 'job_id', 'id', 'reportId', 'report_id', 'data.jobId', 'data.job_id', 'data.id', 'data.reportId'])
  if (jobId === undefined) throw new UpstreamError(`${cfg.label} did not return a job identifier`)
  return { jobId: String(jobId) }
}

export async function engineStatus(
  cfg: EngineConfig,
  jobId: string,
): Promise<{ status: 'queued' | 'running' | 'completed' | 'failed'; output: any; error: string | null; rawStatus: string }> {
  const path = cfg.statusPath.replace('{jobId}', encodeURIComponent(jobId)).replace('{reportId}', encodeURIComponent(jobId))
  const body = await engineFetch(cfg, path, { method: 'GET' })
  const rawStatus = String(dig(body, ['status', 'state', 'data.status', 'data.state', 'job.status', 'job.state']) ?? 'running')
  const error = dig(body, ['error', 'error_message', 'message', 'data.error'])
  const output = dig(body, ['output', 'result', 'data.output', 'data.result', 'report', 'data.report', 'data']) ?? null
  return { status: mapEngineStatus(rawStatus), output, error: error ? String(error) : null, rawStatus }
}

/** Extracts a downloadable artifact reference from an Engine 4 completion payload. */
export function extractReportArtifact(output: any): { url: string | null; base64: string | null; fileName: string | null } {
  const url = dig(output, [
    'pdf_url',
    'pdfUrl',
    'url',
    'report_url',
    'reportUrl',
    'artifact_url',
    'artifactUrl',
    'download_url',
    'downloadUrl',
    'file_url',
    'fileUrl',
    'artifact.url',
    'artifacts.0.url',
  ])
  const base64 = dig(output, ['pdf_base64', 'pdfBase64', 'base64', 'pdf', 'artifact.base64', 'artifact.content_base64', 'file_base64'])
  const fileName = dig(output, ['file_name', 'fileName', 'filename', 'name', 'artifact.file_name'])
  return {
    url: typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null,
    base64: typeof base64 === 'string' ? base64 : null,
    fileName: typeof fileName === 'string' ? fileName : null,
  }
}

/** Downloads a report artifact with size bounds; rejects private hosts. */
export async function downloadReportArtifact(url: string, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new UpstreamError('Invalid report artifact URL')
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new UpstreamError('Report artifact URL must be http(s)')
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
    throw new UpstreamError('Refusing to download a report artifact from a private host')
  }
  let res: Response
  try {
    res = await fetch(parsed.toString(), { headers: { 'User-Agent': 'SkylineAI/1.0' }, signal: AbortSignal.timeout(30_000) })
  } catch (err) {
    throw new UpstreamError(`Report artifact download failed: ${(err as Error).message}`)
  }
  if (!res.ok) throw new UpstreamError(`Report artifact download returned HTTP ${res.status}`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared && declared > maxBytes) throw new UpstreamError('Report artifact exceeds the size limit')
  const arrayBuffer = await res.arrayBuffer()
  if (arrayBuffer.byteLength > maxBytes) throw new UpstreamError('Report artifact exceeds the size limit')
  return Buffer.from(arrayBuffer)
}
