import fs from 'node:fs'
import path from 'node:path'
import QRCode from 'qrcode'
import { generate as totpGenerate, generateSecret, generateURI, verify as totpVerify } from 'otplib'
import { jwtVerify, SignJWT } from 'jose'
import { EmployeeWorkRecord, RecoveryCode, Session, TotpSecret, User } from '../models'
import { getEnv, isProduction } from '../config/env'
import {
  AuthError,
  ConflictError,
  ConfigError,
  RateLimitError,
  ValidationError,
  ForbiddenError,
} from '../core/errors'
import {
  constantTimeEqual,
  decryptSecretText,
  encryptSecret,
  hashPassword,
  randomToken,
  sha256Hex,
  verifyPassword,
} from '../core/crypto'
import { audit } from './audit'
import { getSetting } from './settings'
import { consumeRateLimit } from './rate-limit'
import { getSetupState, initializeWorkspace } from './workspace'

export const SESSION_COOKIE = 'skyline_session'
export const CSRF_COOKIE = 'skyline_csrf'

interface EphemeralStore {
  __skylineEphemeralSecrets?: Record<string, string>
}
const ephemeral = globalThis as unknown as EphemeralStore
const DEV_SECRETS_FILE = path.join(process.cwd(), '.skyline', 'dev-secrets.json')

function loadDevSecrets(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(DEV_SECRETS_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function saveDevSecrets(secrets: Record<string, string>): void {
  try {
    fs.mkdirSync(path.dirname(DEV_SECRETS_FILE), { recursive: true })
    fs.writeFileSync(DEV_SECRETS_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600 })
  } catch (error) {
    console.warn('[skyline] could not write development secrets file:', (error as Error).message)
  }
}

function ephemeralSecret(kind: string): string {
  ephemeral.__skylineEphemeralSecrets ??= loadDevSecrets()
  if (!ephemeral.__skylineEphemeralSecrets[kind]) {
    ephemeral.__skylineEphemeralSecrets[kind] = randomToken(32)
    saveDevSecrets(ephemeral.__skylineEphemeralSecrets)
    console.warn(`[skyline] ${kind} secret is not configured; generated a development secret in .skyline/dev-secrets.json (non-production only)`)
  }
  return ephemeral.__skylineEphemeralSecrets[kind]
}

function jwtSecret(): string {
  const configured = getEnv('JWT_ACCESS_SECRET')
  if (configured) return configured
  if (isProduction()) throw new ConfigError('JWT_ACCESS_SECRET must be configured')
  return ephemeralSecret('jwt')
}

function totpKeyMaterial(): string {
  const key = getEnv('TOTP_ENCRYPTION_KEY')
  if (key) return key
  const jwt = getEnv('JWT_ACCESS_SECRET')
  if (jwt) return `skyline-totp:${jwt}`
  if (isProduction()) throw new ConfigError('TOTP_ENCRYPTION_KEY must be configured')
  return ephemeralSecret('totp')
}

function secretKeyBytes(): Uint8Array {
  return new TextEncoder().encode(jwtSecret())
}

export interface AuthContext {
  user: any
  session: any
  sessionId: string
  userId: string
  kind: 'ceo' | 'employee'
  permissions: string[]
  mfaVerified: boolean
  csrfToken: string
  expiresAt: Date
}

export function publicUser(user: any) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    permissions: user.permissions,
    status: user.status,
    employeeCode: user.employeeCode ?? null,
    totpEnabled: !!user.totpEnabled,
    lastLoginAt: user.lastLoginAt ?? null,
  }
}

export function validatePassword(password: string): void {
  const problems: string[] = []
  if (!password || password.length < 12) problems.push('at least 12 characters')
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password ?? '')).length
  if (classes < 3) problems.push('a mix of at least three of: lowercase, uppercase, numbers, symbols')
  if (problems.length > 0) {
    throw new ValidationError(`Password must contain ${problems.join(' and ')}`)
  }
}

function normalizeEmail(email: string): string {
  return (email ?? '').trim().toLowerCase()
}

function isValidEmail(email: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
}

async function signSessionToken(userId: string, sessionId: string, kind: string, expiresAt: Date): Promise<string> {
  return new SignJWT({ sid: sessionId, uid: userId, kind })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(secretKeyBytes())
}

export async function createSession(input: {
  userId: string
  kind: 'ceo' | 'employee'
  ip?: string | null
  userAgent?: string | null
  mfaVerified?: boolean
}): Promise<{ token: string; csrfToken: string; expiresAt: Date; sessionId: string }> {
  const ttlMinutes =
    input.kind === 'ceo'
      ? Math.max(5, await getSetting('ceoSessionTtlMinutes'))
      : Math.max(5, await getSetting('employeeSessionTtlMinutes'))
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000)
  const sessionId = randomToken(24)
  const csrfToken = randomToken(24)
  await Session.create({
    sessionId,
    userId: input.userId,
    kind: input.kind,
    mfaVerified: input.mfaVerified ?? false,
    expiresAt,
    ip: input.ip ?? null,
    userAgent: input.userAgent?.slice(0, 300) ?? null,
    csrfToken,
  })
  const token = await signSessionToken(input.userId, sessionId, input.kind, expiresAt)
  return { token, csrfToken, expiresAt, sessionId }
}

export async function authenticateToken(token: string | undefined | null): Promise<AuthContext | null> {
  if (!token) return null
  let payload: { sid?: string; uid?: string; kind?: string }
  try {
    const result = await jwtVerify(token, secretKeyBytes())
    payload = result.payload as typeof payload
  } catch {
    return null
  }
  if (!payload.sid || !payload.uid) return null
  const session = await Session.findOne({ sessionId: payload.sid }).lean() as any
  if (!session) return null
  if (session.revokedAt) return null
  if (new Date(session.expiresAt).getTime() <= Date.now()) return null
  const user = await User.findById(session.userId).lean() as any
  if (!user || user.status !== 'active') return null
  const permissions = user.role === 'ceo' ? ['*'] : (user.permissions ?? [])
  return {
    user,
    session,
    sessionId: session.sessionId,
    userId: String(user._id),
    kind: session.kind,
    permissions,
    mfaVerified: !!session.mfaVerified,
    csrfToken: session.csrfToken ?? '',
    expiresAt: new Date(session.expiresAt),
  }
}

export async function refreshAuthContext(ctx: AuthContext): Promise<AuthContext> {
  const session = await Session.findOne({ sessionId: ctx.sessionId }).lean() as any
  const user = await User.findById(ctx.userId).lean() as any
  if (!session || !user) throw new AuthError()
  return {
    ...ctx,
    user,
    session,
    mfaVerified: !!session.mfaVerified,
    permissions: user.role === 'ceo' ? ['*'] : (user.permissions ?? []),
    expiresAt: new Date(session.expiresAt),
  }
}

export async function getSetup() {
  return getSetupState()
}

export async function setupCeo(input: {
  name: string
  email: string
  password: string
  setupToken?: string
  ip?: string | null
  userAgent?: string | null
}) {
  const state = await getSetupState()
  if (state.hasCeo) throw new ConflictError('A CEO account already exists', 'already_setup')
  const requiredToken = getEnv('CEO_SETUP_TOKEN')
  if (requiredToken) {
    if (!input.setupToken || !constantTimeEqual(input.setupToken.trim(), requiredToken)) {
      throw new AuthError('Invalid setup token', 'invalid_setup_token')
    }
  } else if (isProduction()) {
    throw new ConfigError('CEO_SETUP_TOKEN must be configured before creating the CEO account')
  }

  const email = normalizeEmail(input.email)
  const name = (input.name ?? '').trim()
  if (name.length < 2) throw new ValidationError('Full name is required')
  if (!isValidEmail(email)) throw new ValidationError('A valid email address is required')
  validatePassword(input.password)

  let user: any
  try {
    user = await User.create({
      email,
      name,
      passwordHash: hashPassword(input.password),
      role: 'ceo',
      permissions: ['*'],
      status: 'active',
      employeeCode: 'EMP-000',
      createdBy: 'setup',
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ConflictError('An account with this email already exists')
    throw err
  }
  await initializeWorkspace(email)
  await audit({
    actorType: 'user',
    actorId: String(user._id),
    actorName: name,
    action: 'auth.ceo.bootstrap',
    entityType: 'user',
    entityId: String(user._id),
    summary: 'CEO account created and workspace initialised',
    ip: input.ip,
    userAgent: input.userAgent,
  })
  const session = await createSession({
    userId: String(user._id),
    kind: 'ceo',
    ip: input.ip,
    userAgent: input.userAgent,
  })
  return { user: publicUser(user), ...session, stage: '2fa_setup' as const }
}

export async function login(input: {
  email: string
  password: string
  ip?: string | null
  userAgent?: string | null
}) {
  const email = normalizeEmail(input.email)
  const limit = await consumeRateLimit(`login:${input.ip ?? 'unknown'}:${email}`, 10, 600)
  if (!limit.allowed) throw new RateLimitError('Too many sign-in attempts. Try again shortly.', limit.retryAfterSeconds)

  const user = await User.findOne({ email })
  const genericError = () => new AuthError('Invalid email or password', 'invalid_credentials')

  if (!user) {
    // Perform comparable work to reduce account enumeration via timing.
    verifyPassword(input.password ?? '', hashPassword('timing-equaliser'))
    await audit({ actorType: 'user', actorName: email, action: 'auth.login.failed', summary: 'Unknown email', ip: input.ip, userAgent: input.userAgent })
    throw genericError()
  }
  if (user.status !== 'active') {
    await audit({ actorType: 'user', actorId: String(user._id), actorName: user.email, action: 'auth.login.blocked', summary: `Account ${user.status}`, ip: input.ip })
    throw new ForbiddenError(`This account is ${user.status}. Contact the CEO.`)
  }
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
    throw new RateLimitError('Account temporarily locked after failed attempts.', Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / 1000))
  }
  if (!verifyPassword(input.password ?? '', user.passwordHash)) {
    user.failedLoginAttempts = (user.failedLoginAttempts ?? 0) + 1
    if (user.failedLoginAttempts >= 10) {
      user.lockedUntil = new Date(Date.now() + 15 * 60_000)
      user.failedLoginAttempts = 0
    }
    await user.save()
    await audit({ actorType: 'user', actorId: String(user._id), actorName: user.email, action: 'auth.login.failed', summary: 'Wrong password', ip: input.ip, userAgent: input.userAgent })
    throw genericError()
  }

  user.failedLoginAttempts = 0
  await user.save()

  const session = await createSession({
    userId: String(user._id),
    kind: user.role === 'ceo' ? 'ceo' : 'employee',
    ip: input.ip,
    userAgent: input.userAgent,
  })
  return {
    user: publicUser(user),
    ...session,
    stage: user.totpEnabled ? ('2fa_verify' as const) : ('2fa_setup' as const),
  }
}

export async function beginTotpSetup(ctx: AuthContext) {
  if (ctx.user.totpEnabled) throw new ConflictError('Two-factor authentication is already enabled')
  const limit = await consumeRateLimit(`totp-setup:${ctx.userId}`, 10, 600)
  if (!limit.allowed) throw new RateLimitError('Too many attempts.', limit.retryAfterSeconds)
  const secret = generateSecret()
  await TotpSecret.updateOne(
    { userId: ctx.userId },
    { $set: { encryptedSecret: encryptSecret(secret, totpKeyMaterial()), confirmedAt: null } },
    { upsert: true },
  )
  const uri = generateURI({ issuer: 'Skyline AI', label: ctx.user.email, secret })
  const qrDataUrl = await QRCode.toDataURL(uri, { errorCorrectionLevel: 'M', margin: 1, width: 240 })
  return { otpauthUrl: uri, qrDataUrl, manualKey: secret }
}

async function verifyTotpForUser(userId: string, code: string): Promise<boolean> {
  const doc = await TotpSecret.findOne({ userId }).lean() as any
  if (!doc?.encryptedSecret) return false
  try {
    const secret = decryptSecretText(doc.encryptedSecret, totpKeyMaterial())
    const result = await totpVerify({ secret, token: code, epochTolerance: 60 })
    return !!result.valid
  } catch {
    return false
  }
}

async function issueRecoveryCodes(userId: string): Promise<string[]> {
  await RecoveryCode.deleteMany({ userId, usedAt: null })
  const codes: string[] = []
  const docs: { userId: string; codeHash: string }[] = []
  for (let i = 0; i < 10; i += 1) {
    const raw = randomToken(6).replace(/[^a-z0-9]/gi, '').toUpperCase().padEnd(8, 'X').slice(0, 8)
    const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`
    codes.push(code)
    docs.push({ userId, codeHash: sha256Hex(code) })
  }
  await RecoveryCode.insertMany(docs)
  return codes
}

export async function confirmTotpSetup(ctx: AuthContext, code: string) {
  if (ctx.user.totpEnabled) throw new ConflictError('Two-factor authentication is already enabled')
  if (!/^\d{6}$/.test((code ?? '').trim())) throw new ValidationError('Enter the 6-digit code from your authenticator app')
  const valid = await verifyTotpForUser(ctx.userId, code.trim())
  if (!valid) throw new AuthError('That code is not valid. Check your authenticator and try again.', 'invalid_totp')
  await User.updateOne({ _id: ctx.userId }, { $set: { totpEnabled: true, totpEnrolledAt: new Date() } })
  await TotpSecret.updateOne({ userId: ctx.userId }, { $set: { confirmedAt: new Date() } })
  const recoveryCodes = await issueRecoveryCodes(ctx.userId)
  await Session.updateOne({ sessionId: ctx.sessionId }, { $set: { mfaVerified: true } })
  await User.updateOne({ _id: ctx.userId }, { $set: { lastLoginAt: new Date() } })
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.email, action: 'auth.2fa.enabled', summary: 'Two-factor authentication enabled' })
  await recordLoginWork(ctx)
  return { recoveryCodes }
}

async function recordLoginWork(ctx: AuthContext) {
  try {
    await EmployeeWorkRecord.create({
      employeeId: ctx.userId,
      type: 'login',
      summary: `${ctx.kind === 'ceo' ? 'CEO' : 'Employee'} signed in`,
    })
  } catch {
    // work record is non-critical
  }
}

export async function verifySecondFactor(ctx: AuthContext, rawCode: string) {
  const session = await Session.findOne({ sessionId: ctx.sessionId })
  if (!session || session.revokedAt) throw new AuthError()
  if (session.mfaVerified) return { verified: true }
  if (session.mfaLockedUntil && new Date(session.mfaLockedUntil).getTime() > Date.now()) {
    throw new RateLimitError('Too many verification attempts. Try again later.', Math.ceil((new Date(session.mfaLockedUntil).getTime() - Date.now()) / 1000))
  }
  const code = (rawCode ?? '').trim()
  if (!code) throw new ValidationError('Enter your verification code')

  let valid = false
  if (/^\d{6}$/.test(code)) {
    valid = await verifyTotpForUser(ctx.userId, code)
  } else if (/^[A-Za-z0-9-]{6,20}$/.test(code)) {
    const normalized = code.toUpperCase()
    const recovery = await RecoveryCode.findOne({ userId: ctx.userId, codeHash: sha256Hex(normalized), usedAt: null })
    if (recovery) {
      recovery.usedAt = new Date()
      await recovery.save()
      valid = true
    }
  }

  if (!valid) {
    session.mfaFailedAttempts = (session.mfaFailedAttempts ?? 0) + 1
    if (session.mfaFailedAttempts >= 5) {
      session.mfaLockedUntil = new Date(Date.now() + 15 * 60_000)
      session.mfaFailedAttempts = 0
    }
    await session.save()
    await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.email, action: 'auth.2fa.failed', summary: 'Invalid verification code' })
    throw new AuthError('Invalid verification code', 'invalid_code')
  }

  session.mfaVerified = true
  session.mfaFailedAttempts = 0
  session.mfaLockedUntil = null
  session.lastSeenAt = new Date()
  await session.save()
  await User.updateOne({ _id: ctx.userId }, { $set: { lastLoginAt: new Date() } })
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.email, action: 'auth.login.succeeded', summary: 'Signed in with 2FA' })
  await recordLoginWork(ctx)
  return { verified: true }
}

export async function logout(ctx: AuthContext, ip?: string | null) {
  await Session.updateOne({ sessionId: ctx.sessionId }, { $set: { revokedAt: new Date() } })
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: ctx.user.email, action: 'auth.logout', summary: 'Signed out', ip })
}

export async function revokeUserSessions(userId: string, exceptSessionId?: string) {
  const filter: Record<string, unknown> = { userId, revokedAt: null }
  if (exceptSessionId) filter.sessionId = { $ne: exceptSessionId }
  await Session.updateMany(filter, { $set: { revokedAt: new Date() } })
}

export async function changePassword(ctx: AuthContext, currentPassword: string, nextPassword: string) {
  const user = await User.findById(ctx.userId)
  if (!user) throw new AuthError()
  if (!verifyPassword(currentPassword ?? '', user.passwordHash)) {
    throw new AuthError('Current password is incorrect', 'invalid_current_password')
  }
  validatePassword(nextPassword)
  if (currentPassword === nextPassword) throw new ValidationError('New password must differ from the current password')
  user.passwordHash = hashPassword(nextPassword)
  await user.save()
  await revokeUserSessions(ctx.userId, ctx.sessionId)
  await audit({ actorType: 'user', actorId: ctx.userId, actorName: user.email, action: 'auth.password.changed', summary: 'Password changed; other sessions revoked' })
}

export async function getMe(ctx: AuthContext) {
  const fresh = await refreshAuthContext(ctx)
  return {
    user: publicUser(fresh.user),
    session: {
      id: fresh.sessionId,
      kind: fresh.kind,
      mfaVerified: fresh.mfaVerified,
      expiresAt: fresh.expiresAt,
    },
    roleName: fresh.kind === 'ceo' ? 'Chief Executive Officer' : fresh.user.role,
  }
}

export { totpGenerate }
