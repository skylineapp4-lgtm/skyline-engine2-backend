import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto'

const SCRYPT_KEYLEN = 64

export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN)
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  try {
    const salt = Buffer.from(parts[1], 'base64url')
    const expected = Buffer.from(parts[2], 'base64url')
    const derived = scryptSync(password, salt, expected.length)
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  } catch {
    return false
  }
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

export function hmacSha256Hex(key: string, data: string | Buffer): string {
  return createHmac('sha256', key).update(data).digest('hex')
}

export function hmacSha512Hex(key: string, data: string | Buffer): string {
  return createHmac('sha512', key).update(data).digest('hex')
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function deriveAesKey(keyMaterial: string): Buffer {
  return createHash('sha256').update(keyMaterial).digest()
}

/** AES-256-GCM encryption for secrets at rest (TOTP secrets, backup artifacts). */
export function encryptSecret(plaintext: string | Buffer, keyMaterial: string): string {
  const key = deriveAesKey(keyMaterial)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`
}

export function decryptSecret(payload: string, keyMaterial: string): Buffer {
  const [version, ivB64, tagB64, dataB64] = payload.split('.')
  if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) throw new Error('Unsupported secret payload')
  const key = deriveAesKey(keyMaterial)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()])
}

export function decryptSecretText(payload: string, keyMaterial: string): string {
  return decryptSecret(payload, keyMaterial).toString('utf8')
}

/** Masks secrets inside log/audit payloads. */
export function redactSecrets<T>(value: T): T {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v)) as unknown as T
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/secret|password|token|authorization|api[_-]?key|credential/i.test(k)) out[k] = '[redacted]'
      else out[k] = redactSecrets(v)
    }
    return out as T
  }
  return value
}
