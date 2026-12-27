import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { ensureDb } from './db/mongoose'
import { getEnv, getMode } from './config/env'
import { csrfProtect, errorResponse, requireAuth, type AppEnv } from './http'
import { authRoutes } from './routes/auth'
import { peopleRoutes } from './routes/people-agents'
import { commerceRoutes, webhookRoutes } from './routes/commerce'
import { systemRoutes } from './routes/system'

export const app = new Hono<AppEnv>().basePath('/api/v1')

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  await next()
})

function allowedOrigins(): string[] {
  return [getEnv('FRONTEND_URL'), getEnv('APP_BASE_URL'), ...getEnv('CORS_ORIGINS').split(',')]
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean)
}

app.use(
  '*',
  cors({
    origin: (origin) => (origin && allowedOrigins().includes(origin.replace(/\/+$/, '')) ? origin : null),
    credentials: true,
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'x-csrf-token'],
  }),
)

// Public liveness probe — deliberately does not require a database connection.
app.get('/health', async (c) => {
  let workerHeartbeat: string | null = null
  try {
    const { SystemSetting } = await import('./models')
    const doc = (await SystemSetting.findOne({ key: 'workerHeartbeat' }).lean()) as any
    workerHeartbeat = doc?.value?.at ? new Date(doc.value.at).toISOString() : null
  } catch {
    workerHeartbeat = null
  }
  return c.json({ ok: true, data: { mode: getMode(), workerHeartbeat, time: new Date().toISOString() } })
})

// Every other endpoint requires MongoDB.
app.use('*', async (_c, next) => {
  await ensureDb()
  await next()
})

// Unauthenticated auth endpoints + public Paystack webhook (signature-verified in-service).
app.route('/', authRoutes)
app.route('/', webhookRoutes)

// Everything mounted here requires a fully verified session (password + 2FA) and CSRF protection.
const protectedApp = new Hono<AppEnv>()
protectedApp.use('*', requireAuth, csrfProtect)
protectedApp.route('/', peopleRoutes)
protectedApp.route('/', commerceRoutes)
protectedApp.route('/', systemRoutes)
app.route('/', protectedApp)

app.notFound((c) => c.json({ ok: false, error: { code: 'not_found', message: 'Endpoint not found' } }, 404))

app.onError((err, c) => {
  const mapped = errorResponse(err)
  if (mapped) return c.json(mapped.body as any, mapped.status as any)
  console.error('[v0] API error:', err)
  return c.json({ ok: false, error: { code: 'internal_error', message: 'Something went wrong' } }, 500)
})
