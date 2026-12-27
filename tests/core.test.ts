import { describe, expect, it } from 'vitest'
import {
  decryptSecretText,
  encryptSecret,
  hashPassword,
  hmacSha512Hex,
  redactSecrets,
  verifyPassword,
} from '../server/core/crypto'
import { can, CEO_ONLY_PERMISSIONS, sanitizeRolePermissions } from '../server/core/permissions'
import { canTransition, DEAL_TRANSITIONS, ORDER_TRANSITIONS } from '../server/core/states'
import {
  evaluatePaymentVerification,
  mapPaystackVerification,
  verifyPaystackSignature,
  webhookDedupeKey,
} from '../server/core/payments'
import { canSendOutbound, detectOptOut, sanitizeHeaderValue, stripHtml } from '../server/core/communication'
import {
  inferMissingFields,
  normalizeDomain,
  prospectDedupeKey,
  qualificationScore,
  sanitizeCandidate,
  verifyEvidenceGrounding,
} from '../server/core/prospects'
import { evaluateReportArtifact, evaluateResearchOutput, isPdfBuffer } from '../server/core/quality'
import { formatMoney, majorToMinor } from '../lib/money'

describe('credentials and secrets', () => {
  it('hashes and verifies passwords with a unique salt', () => {
    const a = hashPassword('Correct-Horse-1!')
    const b = hashPassword('Correct-Horse-1!')
    expect(a).not.toBe(b)
    expect(verifyPassword('Correct-Horse-1!', a)).toBe(true)
    expect(verifyPassword('wrong-password', a)).toBe(false)
    expect(verifyPassword('anything', 'not-a-hash')).toBe(false)
  })

  it('encrypts secrets with AES-GCM and rejects tampering', () => {
    const key = 'test-key-material'
    const encrypted = encryptSecret('JBSWY3DPEHPK3PXP', key)
    expect(encrypted.startsWith('v1.')).toBe(true)
    expect(encrypted).not.toContain('JBSWY3DPEHPK3PXP')
    expect(decryptSecretText(encrypted, key)).toBe('JBSWY3DPEHPK3PXP')
    const tampered = encrypted.slice(0, -2) + (encrypted.endsWith('AA') ? 'BB' : 'AA')
    expect(() => decryptSecretText(tampered, key)).toThrow()
    expect(() => decryptSecretText(encrypted, 'other-key')).toThrow()
  })

  it('redacts secret-like keys from audit metadata', () => {
    const redacted = redactSecrets({ password: 'p', apiKey: 'k', nested: { authorization: 'Bearer x', safe: 1 }, list: [{ token: 't' }] })
    expect(redacted.password).toBe('[redacted]')
    expect(redacted.apiKey).toBe('[redacted]')
    expect(redacted.nested.authorization).toBe('[redacted]')
    expect(redacted.nested.safe).toBe(1)
    expect(redacted.list[0].token).toBe('[redacted]')
  })
})

describe('permission system', () => {
  it('grants everything to the wildcard CEO role only', () => {
    expect(can(['*'], 'settings.manage')).toBe(true)
    expect(can(['support.read'], 'settings.manage')).toBe(false)
    expect(can([], 'support.read')).toBe(false)
  })

  it('never allows CEO-only permissions to be delegated to employee roles', () => {
    expect(CEO_ONLY_PERMISSIONS).toContain('settings.manage')
    const result = sanitizeRolePermissions(['support.read', 'settings.manage', 'employees.manage', 'made.up'])
    expect(result.allowed).toEqual(['support.read'])
    expect(result.rejected).toEqual(['settings.manage', 'employees.manage', 'made.up'])
  })
})

describe('state machines', () => {
  it('enforces order transitions', () => {
    expect(canTransition(ORDER_TRANSITIONS, 'pending_payment', 'paid')).toBe(true)
    expect(canTransition(ORDER_TRANSITIONS, 'pending_payment', 'delivered')).toBe(false)
    expect(canTransition(ORDER_TRANSITIONS, 'delivered', 'in_preparation')).toBe(false)
    expect(canTransition(ORDER_TRANSITIONS, 'needs_review', 'in_preparation')).toBe(true)
  })

  it('requires an accepted offer before conversion', () => {
    expect(canTransition(DEAL_TRANSITIONS, 'offer_presented', 'agreed')).toBe(true)
    expect(canTransition(DEAL_TRANSITIONS, 'quote_pending_approval', 'agreed')).toBe(false)
  })
})

describe('payment verification', () => {
  const expected = { reference: 'SKY-01000-1', amountMinor: 49900, currency: 'USD', orderId: 'order-1', customerId: 'cust-1' }
  const verified = {
    status: 'success',
    reference: 'SKY-01000-1',
    amountMinor: 49900,
    currency: 'USD',
    transactionId: 123456,
    metadata: { orderId: 'order-1', customerId: 'cust-1' },
  }

  it('accepts a matching successful transaction', () => {
    expect(evaluatePaymentVerification(expected, verified).ok).toBe(true)
  })

  it('rejects amount, currency, reference, status and order mismatches', () => {
    expect(evaluatePaymentVerification(expected, { ...verified, amountMinor: 100 }).code).toBe('amount_mismatch')
    expect(evaluatePaymentVerification(expected, { ...verified, amountMinor: 49900.5 }).ok).toBe(false)
    expect(evaluatePaymentVerification(expected, { ...verified, currency: 'NGN' }).code).toBe('currency_mismatch')
    expect(evaluatePaymentVerification(expected, { ...verified, reference: 'OTHER' }).code).toBe('reference_mismatch')
    expect(evaluatePaymentVerification(expected, { ...verified, status: 'failed' }).code).toBe('not_successful')
    expect(evaluatePaymentVerification(expected, { ...verified, status: 'abandoned' }).ok).toBe(false)
    expect(evaluatePaymentVerification(expected, { ...verified, metadata: { orderId: 'order-2' } }).code).toBe('order_mismatch')
    expect(evaluatePaymentVerification(expected, { ...verified, transactionId: null }).code).toBe('missing_transaction_id')
  })

  it('verifies Paystack webhook signatures with HMAC-SHA512 and rejects forgeries', () => {
    const body = JSON.stringify({ event: 'charge.success', data: { reference: 'SKY-01000-1' } })
    const secret = 'sk_test_secret'
    const signature = hmacSha512Hex(secret, body)
    expect(verifyPaystackSignature(body, signature, secret)).toBe(true)
    expect(verifyPaystackSignature(body, signature, 'other-secret')).toBe(false)
    expect(verifyPaystackSignature(body + ' ', signature, secret)).toBe(false)
    expect(verifyPaystackSignature(body, undefined, secret)).toBe(false)
  })

  it('deduplicates webhook events by provider id, else by body hash', () => {
    expect(webhookDedupeKey('paystack', 'charge.success:42', '{}')).toBe('paystack:charge.success:42')
    const a = webhookDedupeKey('paystack', null, '{"a":1}')
    const b = webhookDedupeKey('paystack', null, '{"a":1}')
    const c = webhookDedupeKey('paystack', null, '{"a":2}')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })

  it('maps a Paystack verify response', () => {
    const mapped = mapPaystackVerification({ status: true, data: { status: 'success', reference: 'r1', amount: 5000, currency: 'USD', id: 9, metadata: { orderId: 'o1' } } })
    expect(mapped).toMatchObject({ status: 'success', reference: 'r1', amountMinor: 5000, currency: 'USD', transactionId: 9 })
  })
})

describe('communication and opt-out', () => {
  it('detects opt-out language', () => {
    expect(detectOptOut('Please unsubscribe me')).toBe(true)
    expect(detectOptOut('Remove me from your list')).toBe(true)
    expect(detectOptOut('No more emails please')).toBe(true)
    expect(detectOptOut('Can you send more details?')).toBe(false)
  })

  it('blocks suppressed recipients, unlisted test-mode recipients, and exhausted follow-ups', () => {
    const base = { suppressed: false, mode: 'test' as const, recipient: 'buyer@example.com', allowlist: ['buyer@example.com'] }
    expect(canSendOutbound(base).allowed).toBe(true)
    expect(canSendOutbound({ ...base, suppressed: true }).reason).toBe('recipient_suppressed')
    expect(canSendOutbound({ ...base, recipient: 'other@example.com' }).reason).toBe('test_mode_recipient_not_allowlisted')
    expect(canSendOutbound({ ...base, allowlist: [] }).reason).toBe('test_mode_no_allowlist')
    expect(canSendOutbound({ ...base, mode: 'live', allowlist: [] }).allowed).toBe(true)
    expect(canSendOutbound({ ...base, followUpCount: 2, maxFollowUps: 2 }).reason).toBe('follow_up_limit_reached')
    expect(
      canSendOutbound({ ...base, followUpCount: 1, maxFollowUps: 2, lastOutboundAt: new Date(), minIntervalHours: 72 }).reason,
    ).toBe('follow_up_interval_not_reached')
    expect(canSendOutbound({ ...base, outreachEnabled: false }).reason).toBe('outreach_disabled')
  })

  it('sanitises headers and strips markup', () => {
    expect(sanitizeHeaderValue('Hello\r\nBcc: evil@x.com')).toBe('Hello Bcc: evil@x.com')
    expect(stripHtml('<p>Hello <b>world</b></p><script>alert(1)</script>')).toBe('Hello world')
  })
})

describe('prospect grounding', () => {
  const sources = [
    { url: 'https://acme.example/about', text: 'Acme Robotics is a robotics company based in Leeds, United Kingdom. Contact us at hello@acme.example.' },
  ]

  it('normalises domains and dedupe keys', () => {
    expect(normalizeDomain('https://www.Acme.example/about')).toBe('acme.example')
    expect(prospectDedupeKey({ domain: 'https://www.acme.example' })).toBe('domain:acme.example')
    expect(prospectDedupeKey({ companyName: 'Acme  Robotics', country: 'UK' })).toBe('name:acme robotics|uk')
  })

  it('accepts candidates whose evidence is verbatim in a retrieved source', () => {
    const candidate = sanitizeCandidate({
      companyName: 'Acme Robotics',
      website: 'https://acme.example',
      industry: 'Robotics',
      city: 'Leeds',
      country: 'United Kingdom',
      description: 'A robotics company.',
      contactEmail: 'hello@acme.example',
      sourceUrls: ['https://acme.example/about'],
      evidence: [{ sourceUrl: 'https://acme.example/about', snippet: 'Acme Robotics is a robotics company based in Leeds' }],
    })
    const result = verifyEvidenceGrounding(candidate, sources)
    expect(result.ok).toBe(true)
    expect(inferMissingFields(candidate)).not.toContain('contactEmail')
    expect(qualificationScore(candidate, { industries: ['robotics'], countries: ['united kingdom'] })).toBeGreaterThan(90)
  })

  it('rejects fabricated evidence, invented emails and unknown source URLs', () => {
    const base = {
      companyName: 'Acme Robotics',
      website: 'https://acme.example',
      sourceUrls: ['https://acme.example/about'],
      evidence: [{ sourceUrl: 'https://acme.example/about', snippet: 'Acme Robotics is a global leader with 5000 staff' }],
    }
    expect(verifyEvidenceGrounding(sanitizeCandidate(base), sources).issues).toContain('evidence_not_grounded_in_sources')

    const inventedEmail = sanitizeCandidate({ ...base, evidence: [{ sourceUrl: 'https://acme.example/about', snippet: 'Acme Robotics is a robotics company' }], contactEmail: 'ceo@acme.example' })
    expect(verifyEvidenceGrounding(inventedEmail, sources).issues).toContain('contact_email_not_grounded')

    const inventedSource = sanitizeCandidate({ ...base, sourceUrls: ['https://made-up.example/x'], evidence: [{ sourceUrl: 'https://made-up.example/x', snippet: 'Acme Robotics is a robotics company' }] })
    const result = verifyEvidenceGrounding(inventedSource, sources)
    expect(result.ok).toBe(false)
    expect(result.issues).toContain('source_urls_not_in_retrieved_set')
  })
})

describe('quality gates', () => {
  const companies = Array.from({ length: 5 }, (_, i) => ({
    name: `Company ${i + 1}`,
    website: `https://company${i + 1}.example`,
    sources: ['https://source.example/a'],
  }))

  it('passes a complete research output with the exact requested count', () => {
    const result = evaluateResearchOutput({ companies }, { companyCount: 5 })
    expect(result.passed).toBe(true)
    expect(result.checks.every((c) => c.passed)).toBe(true)
  })

  it('fails on count mismatch, duplicates or missing sources', () => {
    expect(evaluateResearchOutput({ companies }, { companyCount: 10 }).issues).toContain('company_count_mismatch')
    const dup = [...companies.slice(0, 4), { ...companies[0] }]
    expect(evaluateResearchOutput({ companies: dup }, { companyCount: 5 }).issues).toContain('duplicate_companies')
    const noSources = companies.map((c, i) => (i === 0 ? { ...c, sources: [] } : c))
    expect(evaluateResearchOutput({ companies: noSources }, { companyCount: 5 }).issues).toContain('missing_sources')
    const nameless = [{ ...companies[0], name: '' }, ...companies.slice(1)]
    expect(evaluateResearchOutput({ companies: nameless }, { companyCount: 5 }).issues).toContain('missing_required_fields')
  })

  it('validates PDF artifacts', () => {
    const pdf = Buffer.from('%PDF-1.7\n' + 'x'.repeat(5000))
    expect(isPdfBuffer(pdf)).toBe(true)
    expect(evaluateReportArtifact({ bytes: pdf }).passed).toBe(true)
    expect(evaluateReportArtifact({ bytes: Buffer.from('not a pdf' + 'x'.repeat(5000)) }).issues).toContain('invalid_pdf')
    expect(evaluateReportArtifact({}).issues).toContain('missing_artifact')
  })
})

describe('money helpers', () => {
  it('formats minor units and converts major amounts', () => {
    expect(formatMoney(49900, 'USD')).toBe('$499.00')
    expect(formatMoney(150000, 'NGN')).toContain('1,500.00')
    expect(formatMoney(500, 'JPY')).toContain('500')
    expect(formatMoney(500, 'JPY')).not.toContain('.')
    expect(majorToMinor(19.99, 'USD')).toBe(1999)
    expect(formatMoney(null, 'USD')).toBe('—')
  })
})
