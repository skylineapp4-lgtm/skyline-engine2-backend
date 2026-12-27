import type { Context, Next } from 'hono'
import { deleteCookie, setCookie } from 'hono/cookie'
import type { ZodType } from 'zod'
import { AppError, AuthError, ForbiddenError, ValidationError } from './core/errors'
import { can } from './core/permissions'
import { constantTimeEqual } from './core/crypto'
import { getEnv, isProduction } from './config/env'
import { authenticateToken, CSRF_COOKIE, SESSION_COOKIE, type AuthContext } from './services/auth'

export type AppEnv = { Variables: { auth: AuthContext } }

export function ok(c: Context, data: unknown, status: number = 200) {
  return c.json({ ok: true, data }, status as any)
}

export function param(c: Context, name: string): string {
  const value = c.req.param(name)
  if (!value) throw new ValidationError(`Missing route parameter: ${name}`)
  return value
}

export async function parseBody<T>(c: Context, schema: ZodType<T>): Promise<T> {
  let json: unknown
  try {
    json = await c.req.json()
  } catch {
    throw new ValidationError('Request body must be valid JSON')
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    throw new ValidationError('Validation failed', parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })))
  }
  return parsed.data
}

export function clientInfo(c: Context) {
  const forwarded = c.req.header('x-forwarded-for')
  return {
    ip: forwarded ? forwarded.split(',')[0].trim() : c.req.header('x-real-ip') ?? null,
    userAgent: c.req.header('user-agent') ?? null,
  }
}

function cookieSecurity(c: Context): { secure: boolean; sameSite: 'None' | 'Lax' } {
  if (getEnv('APP_BASE_URL').startsWith('https://')) return { secure: true, sameSite: 'None' }
  const proto = c.req.header('x-forwarded-proto')
  if (proto === 'https') return { secure: true, sameSite: 'None' }
  const host = (c.req.header('host') ?? '').split(':')[0]
  if (/^(localhost|127\.0\.0\.1)$/.test(host)) return { secure: false, sameSite: 'Lax' }
  if (isProduction()) return { secure: true, sameSite: 'None' }
  return { secure: false, sameSite: 'Lax' }
}

export function setSessionCookies(c: Context, session: { token: string; csrfToken: string; expiresAt: Date }) {
  const sec = cookieSecurity(c)
  const maxAge = Math.max(60, Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000))
  setCookie(c, SESSION_COOKIE, session.token, { httpOnly: true, secure: sec.secure, sameSite: sec.sameSite, path: '/', maxAge })
  setCookie(c, CSRF_COOKIE, session.csrfToken, { httpOnly: false, secure: sec.secure, sameSite: sec.sameSite, path: '/', maxAge })
}

export function clearSessionCookies(c: Context) {
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
  deleteCookie(c, CSRF_COOKIE, { path: '/' })
}

/** Accepts password-verified sessions that have not yet completed 2FA (for /auth/2fa/*). */
export const requireSession = async (c: Context<AppEnv>, next: Next) => {
  const ctx = await authenticateToken(c.req.header('cookie') ? getCookieValue(c, SESSION_COOKIE) : undefined)
  if (!ctx) throw new AuthError()
  c.set('auth', ctx)
  await next()
}

export const requireAuth = async (c: Context<AppEnv>, next: Next) => {
  const ctx = await authenticateToken(getCookieValue(c, SESSION_COOKIE))
  if (!ctx) throw new AuthError()
  if (!ctx.mfaVerified) throw new AuthError('Two-factor verification required', 'mfa_required')
  c.set('auth', ctx)
  await next()
}

/** Double-submit CSRF protection for every state-changing authenticated request. */
export const csrfProtect = async (c: Context<AppEnv>, next: Next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()
  const auth = c.get('auth')
  const header = c.req.header('x-csrf-token') ?? ''
  const cookie = getCookieValue(c, CSRF_COOKIE)
  if (!auth || !header || !cookie || !auth.csrfToken) throw new ForbiddenError('Missing CSRF token')
  if (!constantTimeEqual(header, cookie) || !constantTimeEqual(header, auth.csrfToken)) {
    throw new ForbiddenError('CSRF token mismatch')
  }
  await next()
}

export function getCookieValue(c: Context, name: string): string | undefined {
  const header = c.req.header('cookie')
  if (!header) return undefined
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim())
  }
  return undefined
}

export function requirePermission(permission: string) {
  return async (c: Context<AppEnv>, next: Next) => {
    const auth = c.get('auth')
    if (!can(auth.permissions, permission)) throw new ForbiddenError(`Missing permission: ${permission}`)
    await next()
  }
}

export const requireCeo = async (c: Context<AppEnv>, next: Next) => {
  const auth = c.get('auth')
  if (auth.kind !== 'ceo') throw new ForbiddenError('This area is restricted to the CEO')
  await next()
}

export function errorResponse(err: unknown) {
  if (err instanceof AppError) {
    return { status: err.status, body: { ok: false, error: { code: err.code, message: err.message, details: err.details } } }
  }
  const name = (err as { name?: string })?.name
  if (name === 'DatabaseNotConfiguredError') {
    return { status: 503, body: { ok: false, error: { code: 'database_not_configured', message: 'MONGODB_URI is not configured' } } }
  }
  if (name === 'MongooseServerSelectionError' || name === 'MongoNetworkError' || name === 'MongooseError') {
    return { status: 503, body: { ok: false, error: { code: 'database_unavailable', message: 'Database is unavailable right now' } } }
  }
  if ((err as { code?: number })?.code === 11000) {
    return { status: 409, body: { ok: false, error: { code: 'duplicate', message: 'That record already exists' } } }
  }
  return null
}
