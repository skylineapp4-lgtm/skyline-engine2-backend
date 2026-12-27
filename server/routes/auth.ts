import { Hono } from 'hono'
import { z } from 'zod'
import { RateLimitError } from '../core/errors'
import {
  beginTotpSetup,
  changePassword,
  confirmTotpSetup,
  getMe,
  login,
  logout,
  setupCeo,
  verifySecondFactor,
  publicUser,
} from '../services/auth'
import { consumeRateLimit } from '../services/rate-limit'
import { getSetupState } from '../services/workspace'
import {
  clearSessionCookies,
  clientInfo,
  csrfProtect,
  ok,
  parseBody,
  requireAuth,
  requireSession,
  setSessionCookies,
  type AppEnv,
} from '../http'
import { refreshAuthContext } from '../services/auth'

const SetupSchema = z.object({
  name: z.string().min(1),
  email: z.string().min(3),
  password: z.string().min(1),
  setupToken: z.string().optional(),
})

const LoginSchema = z.object({ email: z.string().min(1), password: z.string().min(1) })
const CodeSchema = z.object({ code: z.string().min(1) })
const PasswordSchema = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(1) })

export const authRoutes = new Hono<AppEnv>()

authRoutes.get('/auth/bootstrap', async (c) => {
  const state = await getSetupState()
  return ok(c, state)
})

authRoutes.post('/auth/setup', async (c) => {
  const { ip, userAgent } = clientInfo(c)
  const limit = await consumeRateLimit(`setup:${ip ?? 'unknown'}`, 8, 600)
  if (!limit.allowed) throw new RateLimitError('Too many setup attempts. Try again shortly.', limit.retryAfterSeconds)
  const body = await parseBody(c, SetupSchema)
  const result = await setupCeo({ ...body, ip, userAgent })
  setSessionCookies(c, result)
  return ok(c, { user: result.user, stage: result.stage, expiresAt: result.expiresAt }, 201)
})

authRoutes.post('/auth/login', async (c) => {
  const { ip, userAgent } = clientInfo(c)
  const body = await parseBody(c, LoginSchema)
  const result = await login({ ...body, ip, userAgent })
  setSessionCookies(c, result)
  return ok(c, { user: result.user, stage: result.stage, expiresAt: result.expiresAt })
})

authRoutes.post('/auth/logout', requireSession, csrfProtect, async (c) => {
  const auth = c.get('auth')
  await logout(auth, clientInfo(c).ip)
  clearSessionCookies(c)
  return ok(c, { loggedOut: true })
})

authRoutes.get('/auth/me', requireSession, async (c) => {
  const me = await getMe(c.get('auth'))
  return ok(c, me)
})

authRoutes.post('/auth/2fa/setup', requireSession, csrfProtect, async (c) => {
  const auth = c.get('auth')
  const result = await beginTotpSetup(auth)
  return ok(c, result)
})

authRoutes.post('/auth/2fa/confirm', requireSession, csrfProtect, async (c) => {
  const body = await parseBody(c, CodeSchema)
  const result = await confirmTotpSetup(c.get('auth'), body.code)
  const fresh = await refreshAuthContext(c.get('auth'))
  return ok(c, { ...result, user: publicUser(fresh.user) })
})

authRoutes.post('/auth/2fa/verify', requireSession, csrfProtect, async (c) => {
  const body = await parseBody(c, CodeSchema)
  await verifySecondFactor(c.get('auth'), body.code)
  const fresh = await refreshAuthContext(c.get('auth'))
  return ok(c, {
    verified: true,
    user: publicUser(fresh.user),
    session: { id: fresh.sessionId, kind: fresh.kind, mfaVerified: true, expiresAt: fresh.expiresAt },
  })
})

authRoutes.post('/auth/password', requireAuth, csrfProtect, async (c) => {
  const body = await parseBody(c, PasswordSchema)
  await changePassword(c.get('auth'), body.currentPassword, body.newPassword)
  return ok(c, { changed: true })
})
