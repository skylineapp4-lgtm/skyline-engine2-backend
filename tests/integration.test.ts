import fs from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootHarness, completeTwoFactor, type ApiFn } from './helpers/harness'
import { hmacSha512Hex } from '../server/core/crypto'

const suite = process.env.MONGODB_URI || fs.existsSync('.env.development.local') ? describe : describe.skip

suite('Integration: authentication, commerce, support, resilience (test mode)', () => {
  let h: Awaited<ReturnType<typeof bootHarness>>
  let api: ApiFn
  let stub: Awaited<ReturnType<typeof bootHarness>>['stub']
  let smtp: Awaited<ReturnType<typeof bootHarness>>['smtp']
  let drain: Awaited<ReturnType<typeof bootHarness>>['drainJobs']

  const ceo = { cookies: {} as Record<string, string>, csrf: '', id: '', recoveryCodes: [] as string[] }
  const sam = { cookies: {} as Record<string, string>, csrf: '', id: '', password: '', email: 'sam@skyline.test' }
  const state: Record<string, any> = {}

  beforeAll(async () => {
    h = await bootHarness()
    api = h.api
    stub = h.stub
    smtp = h.smtp
    drain = h.drainJobs
  }, 240_000)

  afterAll(async () => {
    if (h) await h.teardown()
  }, 120_000)

  const sign = (rawBody: string, secret = 'whsec_integration_test') => hmacSha512Hex(secret, rawBody)

  it('bootstraps the CEO only with the setup token and a strong password, and requires 2FA', async () => {
    const bootstrap = await api('GET', '/auth/bootstrap')
    expect(bootstrap.status).toBe(200)
    expect(bootstrap.json.data).toMatchObject({ hasCeo: false, setupAllowed: true, requiresToken: true })

    const badToken = await api('POST', '/auth/setup', { body: { name: 'Ada CEO', email: 'ceo@example.test', password: 'Very-Strong-Pass-1!', setupToken: 'wrong' } })
    expect(badToken.status).toBe(401)

    const weak = await api('POST', '/auth/setup', { body: { name: 'Ada CEO', email: 'ceo@example.test', password: 'short', setupToken: 'setup-token-integration' } })
    expect(weak.status).toBe(422)

    const created = await api('POST', '/auth/setup', { body: { name: 'Ada CEO', email: 'ceo@example.test', password: 'Very-Strong-Pass-1!', setupToken: 'setup-token-integration' } })
    expect(created.status).toBe(201)
    expect(created.json.data.stage).toBe('2fa_setup')
    expect(created.cookies.skyline_session).toBeTruthy()
    expect(created.cookies.skyline_csrf).toBeTruthy()
    ceo.cookies = created.cookies
    ceo.csrf = created.cookies.skyline_csrf
    ceo.id = created.json.data.user.id

    const me = await api('GET', '/auth/me', { cookies: ceo.cookies })
    expect(me.status).toBe(200)
    expect(me.json.data.session.mfaVerified).toBe(false)
    expect(me.json.data.user.role).toBe('ceo')

    const blocked = await api('GET', '/dashboard', { cookies: ceo.cookies })
    expect(blocked.status).toBe(401)
    expect(blocked.json.error.code).toBe('mfa_required')

    const second = await api('POST', '/auth/setup', { body: { name: 'Other', email: 'other@example.test', password: 'Very-Strong-Pass-1!', setupToken: 'setup-token-integration' } })
    expect(second.status).toBe(409)
  })

  it('enforces CSRF on state-changing requests and completes TOTP enrolment with recovery codes', async () => {
    const noCsrf = await api('POST', '/auth/2fa/setup', { cookies: ceo.cookies })
    expect(noCsrf.status).toBe(403)

    const setup = await api('POST', '/auth/2fa/setup', { cookies: ceo.cookies, csrf: ceo.csrf })
    expect(setup.status).toBe(200)
    expect(setup.json.data.manualKey).toBeTruthy()
    expect(setup.json.data.qrDataUrl.startsWith('data:image/png')).toBe(true)

    const { generate } = await import('otplib')
    const wrong = await api('POST', '/auth/2fa/confirm', { cookies: ceo.cookies, csrf: ceo.csrf, body: { code: '000000' } })
    expect(wrong.status).toBe(401)

    const code = await generate({ secret: setup.json.data.manualKey })
    const confirm = await api('POST', '/auth/2fa/confirm', { cookies: ceo.cookies, csrf: ceo.csrf, body: { code } })
    expect(confirm.status).toBe(200)
    expect(confirm.json.data.recoveryCodes).toHaveLength(10)
    ceo.recoveryCodes = confirm.json.data.recoveryCodes

    const me = await api('GET', '/auth/me', { cookies: ceo.cookies })
    expect(me.json.data.session.mfaVerified).toBe(true)

    const dashboard = await api('GET', '/dashboard', { cookies: ceo.cookies })
    expect(dashboard.status).toBe(200)
    expect(dashboard.json.data.metrics).toBeTruthy()

    const missingCsrfPost = await api('POST', '/support-cases', { cookies: ceo.cookies, body: { category: 'other', title: 'No csrf', description: 'x' } })
    expect(missingCsrfPost.status).toBe(403)

    const logout = await api('POST', '/auth/logout', { cookies: ceo.cookies, csrf: ceo.csrf })
    expect(logout.status).toBe(200)
    const afterLogout = await api('GET', '/auth/me', { cookies: ceo.cookies })
    expect(afterLogout.status).toBe(401)
  })

  it('login requires password + TOTP and recovery codes are single-use', async () => {
    const wrong = await api('POST', '/auth/login', { body: { email: 'ceo@example.test', password: 'wrong-password' } })
    expect(wrong.status).toBe(401)
    expect(wrong.json.error.code).toBe('invalid_credentials')

    const login = await api('POST', '/auth/login', { body: { email: 'ceo@example.test', password: 'Very-Strong-Pass-1!' } })
    expect(login.status).toBe(200)
    expect(login.json.data.stage).toBe('2fa_verify')
    const pending = login.cookies
    const pendingCsrf = login.cookies.skyline_csrf

    const stillBlocked = await api('GET', '/dashboard', { cookies: pending })
    expect(stillBlocked.status).toBe(401)

    const badCode = await api('POST', '/auth/2fa/verify', { cookies: pending, csrf: pendingCsrf, body: { code: '111111' } })
    expect(badCode.status).toBe(401)

    const { TotpSecret } = await import('../server/models')
    const { decryptSecretText } = await import('../server/core/crypto')
    const secretDoc: any = await TotpSecret.findOne({ userId: ceo.id }).lean()
    const secret = decryptSecretText(secretDoc.encryptedSecret, process.env.TOTP_ENCRYPTION_KEY!)
    const { generate } = await import('otplib')
    const verified = await api('POST', '/auth/2fa/verify', { cookies: pending, csrf: pendingCsrf, body: { code: await generate({ secret }) } })
    expect(verified.status).toBe(200)
    expect(verified.json.data.verified).toBe(true)
    ceo.cookies = pending
    ceo.csrf = pendingCsrf

    // Recovery code works once.
    const login2 = await api('POST', '/auth/login', { body: { email: 'ceo@example.test', password: 'Very-Strong-Pass-1!' } })
    const recovered = await api('POST', '/auth/2fa/verify', { cookies: login2.cookies, csrf: login2.cookies.skyline_csrf, body: { code: ceo.recoveryCodes[0] } })
    expect(recovered.status).toBe(200)
    const login3 = await api('POST', '/auth/login', { body: { email: 'ceo@example.test', password: 'Very-Strong-Pass-1!' } })
    const reused = await api('POST', '/auth/2fa/verify', { cookies: login3.cookies, csrf: login3.cookies.skyline_csrf, body: { code: ceo.recoveryCodes[0] } })
    expect(reused.status).toBe(401)

    const login4 = await api('POST', '/auth/login', { body: { email: 'ceo@example.test', password: 'Very-Strong-Pass-1!' } })
    const okVerify = await api('POST', '/auth/2fa/verify', { cookies: login4.cookies, csrf: login4.cookies.skyline_csrf, body: { code: await generate({ secret }) } })
    expect(okVerify.status).toBe(200)
    ceo.cookies = login4.cookies
    ceo.csrf = login4.cookies.skyline_csrf
  })

  it('creates employees without CEO-only permissions and enforces role boundaries', async () => {
    const escalated = await api('POST', '/employees', {
      cookies: ceo.cookies,
      csrf: ceo.csrf,
      body: { name: 'Bad Actor', email: 'bad@skyline.test', role: 'support_specialist', permissions: ['support.read', 'settings.manage'] },
    })
    expect(escalated.status).toBe(422)

    const created = await api('POST', '/employees', {
      cookies: ceo.cookies,
      csrf: ceo.csrf,
      body: { name: 'Sam Support', email: sam.email, role: 'support_specialist' },
    })
    expect(created.status).toBe(201)
    sam.id = created.json.data.employee.id
    sam.password = created.json.data.temporaryPassword
    expect(created.json.data.employee.permissions).toContain('support.handle')
    expect(created.json.data.employee.permissions).not.toContain('settings.manage')

    const login = await api('POST', '/auth/login', { body: { email: sam.email, password: sam.password } })
    expect(login.status).toBe(200)
    expect(login.json.data.stage).toBe('2fa_setup')
    sam.cookies = login.cookies
    sam.csrf = login.cookies.skyline_csrf
    await completeTwoFactor(api, sam.cookies, sam.csrf)

    const dash = await api('GET', '/dashboard', { cookies: sam.cookies })
    expect(dash.status).toBe(200)
    expect(dash.json.data.myCases).toBeDefined()

    const forbiddenSettings = await api('GET', '/settings', { cookies: sam.cookies })
    expect(forbiddenSettings.status).toBe(403)
    const forbiddenEmployees = await api('GET', '/employees', { cookies: sam.cookies })
    expect(forbiddenEmployees.status).toBe(403)
    const forbiddenAudit = await api('GET', '/audit', { cookies: sam.cookies })
    expect(forbiddenAudit.status).toBe(403)

    // Suspension revokes access immediately.
    const temp = await api('POST', '/employees', { cookies: ceo.cookies, csrf: ceo.csrf, body: { name: 'Temp Worker', email: 'temp@skyline.test', role: 'delivery_coordinator' } })
    const tempId = temp.json.data.employee.id
    const suspend = await api('POST', `/employees/${tempId}/suspend`, { cookies: ceo.cookies, csrf: ceo.csrf })
    expect(suspend.status).toBe(200)
    const blockedLogin = await api('POST', '/auth/login', { body: { email: 'temp@skyline.test', password: temp.json.data.temporaryPassword } })
    expect(blockedLogin.status).toBe(403)
  })

  it('prices deals from approved price versions and creates a pending order after acceptance', async () => {
    const pkg = await api('POST', '/packages', {
      cookies: ceo.cookies,
      csrf: ceo.csrf,
      body: { key: 'starter-10', name: 'Starter — 10 companies', companyCount: 10, amountMinor: 49900, currency: 'USD' },
    })
    expect(pkg.status).toBe(201)
    state.packageId = pkg.json.data.package.id

    const priceV2 = await api('POST', `/packages/${state.packageId}/prices`, {
      cookies: ceo.cookies,
      csrf: ceo.csrf,
      body: { amountMinor: 59900, currency: 'USD', notes: 'Updated price' },
    })
    expect(priceV2.status).toBe(201)

    const customer = await api('POST', '/customers', { cookies: ceo.cookies, csrf: ceo.csrf, body: { name: 'Buyer Co', email: 'buyer@example.com' } })
    expect(customer.status).toBe(201)
    state.customerId = customer.json.data.customer._id

    const deal = await api('POST', '/deals', { cookies: ceo.cookies, csrf: ceo.csrf, body: { customerId: state.customerId, packageKey: 'starter-10' } })
    expect(deal.status).toBe(201)
    expect(deal.json.data.deal.agreedPrice.amountMinor).toBe(59900)
    expect(deal.json.data.deal.status).toBe('offer_presented')

    const agreement = await api('POST', `/deals/${deal.json.data.deal._id}/agreement`, { cookies: ceo.cookies, csrf: ceo.csrf, body: { agreementText: 'Yes, please proceed with the 10-company package at $599.' } })
    expect(agreement.status).toBe(200)

    await drain()
    const { Order, PaymentAttempt } = await import('../server/models')
    const order: any = await Order.findOne({ orderId: undefined, status: 'pending_payment' }).sort({ createdAt: -1 }).lean()
    expect(order).toBeTruthy()
    expect(order.packageSnapshot.amountMinor).toBe(59900)
    expect(order.packageSnapshot.currency).toBe('USD')
    state.order1Id = String(order._id)

    const attempt: any = await PaymentAttempt.findOne({ orderId: order._id }).lean()
    expect(attempt?.authorizationUrl).toContain('stub.paystack.local/pay/')
    expect(attempt.mode).toBe('test')
    state.ref1 = attempt.reference
    const stubRecord = stub.state.paystack.get(attempt.reference)
    expect(stubRecord?.amount).toBe(59900)
    expect(stubRecord?.metadata.orderId).toBe(String(order._id))

    const linkMail = stub.state.smtpMessages.find((m) => m.to.includes('buyer@example.com') && m.subject.includes(order.orderNumber))
    expect(linkMail).toBeTruthy()
    expect(linkMail!.text).toContain(attempt.authorizationUrl)
  })

  it('verifies payments exactly once across re-verification and duplicate webhooks', async () => {
    const record = stub.state.paystack.get(state.ref1)!
    record.status = 'success'

    const verify = await api('POST', '/payments/verify', { cookies: ceo.cookies, csrf: ceo.csrf, body: { reference: state.ref1 } })
    expect(verify.status).toBe(200)
    expect(verify.json.data.outcome.status).toBe('verified')
    await drain()

    const { Order, Payment, PaymentAttempt, EventRecord } = await import('../server/models')
    let order: any = await Order.findById(state.order1Id).lean()
    expect(order.status).toBe('paid')
    expect(order.paymentId).toBeTruthy()
    expect(await Payment.countDocuments({ reference: state.ref1 })).toBe(1)
    expect((await PaymentAttempt.findOne({ reference: state.ref1 }).lean())!.status).toBe('verified')

    const again = await api('POST', '/payments/verify', { cookies: ceo.cookies, csrf: ceo.csrf, body: { reference: state.ref1 } })
    expect(again.json.data.outcome.status).toBe('verified')
    expect(await Payment.countDocuments({ reference: state.ref1 })).toBe(1)

    // Same webhook twice: one WebhookEvent, still one Payment and one payment.verified event.
    const rawBody = JSON.stringify({ event: 'charge.success', data: { id: 777001, reference: state.ref1 } })
    const first = await api('POST', '/webhooks/paystack', { rawBody, headers: { 'x-paystack-signature': sign(rawBody) } })
    expect(first.status).toBe(200)
    const second = await api('POST', '/webhooks/paystack', { rawBody, headers: { 'x-paystack-signature': sign(rawBody) } })
    expect(second.status).toBe(200)
    await drain()
    expect(await Payment.countDocuments({ reference: state.ref1 })).toBe(1)
    expect(await EventRecord.countDocuments({ idempotencyKey: `payment.verified:${state.ref1}` })).toBe(1)
    const { WebhookEvent } = await import('../server/models')
    expect(await WebhookEvent.countDocuments({ reference: state.ref1 })).toBe(1)
    // Test-mode orders are not auto-prepared even though payment is verified.
    order = await Order.findById(state.order1Id).lean()
    expect(order.status).toBe('paid')
  })

  it('rejects forged webhooks and amount mismatches without marking orders paid; opens a case and assigns it', async () => {
    // Second order via the same approved flow.
    const deal = await api('POST', '/deals', { cookies: ceo.cookies, csrf: ceo.csrf, body: { customerId: state.customerId, packageKey: 'starter-10' } })
    await api('POST', `/deals/${deal.json.data.deal._id}/agreement`, { cookies: ceo.cookies, csrf: ceo.csrf, body: { agreementText: 'Confirmed for 10 companies at $599.' } })
    await drain()
    const { Order, PaymentAttempt, SupportCase, WebhookEvent } = await import('../server/models')
    const order2: any = await Order.findOne({ status: 'pending_payment' }).sort({ createdAt: -1 }).lean()
    state.order2Id = String(order2._id)
    const attempt2: any = await PaymentAttempt.findOne({ orderId: order2._id }).lean()
    state.ref2 = attempt2.reference

    const forgedBody = JSON.stringify({ event: 'charge.success', data: { id: 888001, reference: state.ref2 } })
    const forged = await api('POST', '/webhooks/paystack', { rawBody: forgedBody, headers: { 'x-paystack-signature': sign(forgedBody, 'wrong-secret') } })
    expect(forged.status).toBe(401)
    const forgedEvent: any = await WebhookEvent.findOne({ reference: state.ref2 }).lean()
    expect(forgedEvent.signatureValid).toBe(false)
    expect(forgedEvent.status).toBe('ignored')

    // Provider reports success but with the wrong amount.
    const record2 = stub.state.paystack.get(state.ref2)!
    record2.status = 'success'
    record2.amount = 100
    const verify = await api('POST', '/payments/verify', { cookies: ceo.cookies, csrf: ceo.csrf, body: { reference: state.ref2 } })
    expect(verify.json.data.outcome.status).toBe('mismatch')
    expect(verify.json.data.outcome.code).toBe('amount_mismatch')
    await drain()

    const stillUnpaid: any = await Order.findById(state.order2Id).lean()
    expect(stillUnpaid.status).toBe('pending_payment')
    expect((await PaymentAttempt.findOne({ reference: state.ref2 }).lean())!.status).toBe('mismatch')

    const mismatchCase: any = await SupportCase.findOne({ orderId: state.order2Id, category: 'payment_amount_mismatch' }).lean()
    expect(mismatchCase).toBeTruthy()
    expect(mismatchCase.priority).toBe('critical')
    expect(mismatchCase.assignedToName).toBe('Sam Support')
    state.mismatchCaseId = String(mismatchCase._id)

    // A valid webhook for the same mismatched reference cannot override the gate.
    const rawBody = JSON.stringify({ event: 'charge.success', data: { id: 888002, reference: state.ref2 } })
    const webhook = await api('POST', '/webhooks/paystack', { rawBody, headers: { 'x-paystack-signature': sign(rawBody) } })
    expect(webhook.status).toBe(200)
    await drain()
    const finalOrder: any = await Order.findById(state.order2Id).lean()
    expect(finalOrder.status).toBe('pending_payment')
    const processed: any = await WebhookEvent.findOne({ providerEventId: 'charge.success:888002' }).lean()
    expect(processed.status).toBe('processed')
    expect(processed.processingResult.status).toBe('mismatch')
  })

  it('lets the assigned employee work the case, reopen it, and drives compensation through CEO approval', async () => {
    const list = await api('GET', '/support-cases', { cookies: sam.cookies })
    expect(list.status).toBe(200)
    expect(list.json.data.cases.length).toBeGreaterThan(0)
    expect(list.json.data.cases.every((c: any) => c.assignedToName === 'Sam Support')).toBe(true)

    const details = await api('GET', `/support-cases/${state.mismatchCaseId}`, { cookies: sam.cookies })
    expect(details.status).toBe(200)
    expect(details.json.data.linked.customer.email).toBe('buyer@example.com')

    // Customer data is scoped to cases the employee handles.
    const allowedCustomer = await api('GET', `/customers/${state.customerId}`, { cookies: sam.cookies })
    expect(allowedCustomer.status).toBe(200)
    const { Customer } = await import('../server/models')
    const other = await Customer.create({ name: 'Unrelated Ltd', email: 'unrelated@example.com' })
    const forbiddenCustomer = await api('GET', `/customers/${other._id}`, { cookies: sam.cookies })
    expect(forbiddenCustomer.status).toBe(403)

    const note = await api('POST', `/support-cases/${state.mismatchCaseId}/note`, { cookies: sam.cookies, csrf: sam.csrf, body: { text: 'Contacted the customer, verifying the charge in Paystack.' } })
    expect(note.status).toBe(200)
    const status = await api('POST', `/support-cases/${state.mismatchCaseId}/status`, { cookies: sam.cookies, csrf: sam.csrf, body: { status: 'in_progress' } })
    expect(status.status).toBe(200)
    const resolve1 = await api('POST', `/support-cases/${state.mismatchCaseId}/resolve`, { cookies: sam.cookies, csrf: sam.csrf, body: { resolutionSummary: 'Repriced the link; customer paid the full amount.', customerOutcome: 'Customer paid correctly' } })
    expect(resolve1.status).toBe(200)
    expect(resolve1.json.data.case.status).toBe('resolved')

    const reopen = await api('POST', `/support-cases/${state.mismatchCaseId}/reopen`, { cookies: ceo.cookies, csrf: ceo.csrf, body: { reason: 'Customer reports a duplicate charge' } })
    expect(reopen.status).toBe(200)
    expect(reopen.json.data.case.reopenedCount).toBe(1)
    const resolve2 = await api('POST', `/support-cases/${state.mismatchCaseId}/resolve`, { cookies: sam.cookies, csrf: sam.csrf, body: { resolutionSummary: 'Confirmed single charge; explained the pending authorisation.', customerOutcome: 'Customer satisfied' } })
    expect(resolve2.status).toBe(200)
    expect(resolve2.json.data.case.status).toBe('resolved')

    const rate = await api('POST', '/compensation/rates', {
      cookies: ceo.cookies,
      csrf: ceo.csrf,
      body: {
        name: 'Standard support rate',
        currency: 'USD',
        rules: [
          { priority: 'low', amountMinor: 200 },
          { priority: 'normal', amountMinor: 500 },
          { priority: 'high', amountMinor: 1000 },
          { priority: 'critical', amountMinor: 2000 },
        ],
        reopenPenaltyMinor: 200,
      },
    })
    expect(rate.status).toBe(201)
    const now = new Date()
    const generated = await api('POST', '/compensation/reports/generate', {
      cookies: ceo.cookies,
      csrf: ceo.csrf,
      body: { periodStart: new Date(now.getTime() - 24 * 3600_000).toISOString(), periodEnd: new Date(now.getTime() + 24 * 3600_000).toISOString() },
    })
    expect(generated.status).toBe(200)
    const report = generated.json.data.reports.find((r: any) => r.employeeName === 'Sam Support')
    expect(report).toBeTruthy()
    expect(report.status).toBe('draft')
    expect(report.lines).toHaveLength(1)
    expect(report.lines[0].amountMinor).toBe(1800) // critical 2000 minus 200 reopen penalty
    expect(report.totalMinor).toBe(1800)

    const approve = await api('POST', `/compensation/reports/${report._id}/approve`, { cookies: ceo.cookies, csrf: ceo.csrf, body: { note: 'Approved' } })
    expect(approve.status).toBe(200)
    expect(approve.json.data.report.status).toBe('approved')
    const mine = await api('GET', '/compensation/reports', { cookies: sam.cookies })
    expect(mine.json.data.reports[0].status).toBe('approved')
    const secondDecision = await api('POST', `/compensation/reports/${report._id}/reject`, { cookies: ceo.cookies, csrf: ceo.csrf, body: { note: 'Changed mind' } })
    expect(secondDecision.status).toBe(409)
  })

  it('assigns by eligibility and capacity, escalates when nobody is available, and flags missed delivery targets', async () => {
    const capacityUpdate = await api('PATCH', '/settings', { cookies: ceo.cookies, csrf: ceo.csrf, body: { updates: { supportCaseCapacityPerEmployee: 1 } } })
    expect(capacityUpdate.status).toBe(200)

    const coordinator = await api('POST', '/employees', { cookies: ceo.cookies, csrf: ceo.csrf, body: { name: 'Dana Delivery', email: 'dana@skyline.test', role: 'delivery_coordinator' } })
    expect(coordinator.status).toBe(201)

    const { SupportCase } = await import('../server/models')
    const created: any[] = []
    for (const title of ['First queued case', 'Second queued case', 'Third queued case']) {
      const res = await api('POST', '/support-cases', { cookies: ceo.cookies, csrf: ceo.csrf, body: { category: 'other', priority: 'normal', title, description: `${title} for capacity test` } })
      expect(res.status).toBe(201)
      created.push(res.json.data.case)
    }
    await drain()
    const refreshed = await Promise.all(created.map((c) => SupportCase.findById(c._id || c.id).lean() as Promise<any>))
    expect(refreshed[0].assignedToName).toBe('Dana Delivery')
    expect(refreshed[1].assignedToName).toBe('Sam Support')
    expect(refreshed[2].status).toBe('escalated')
    expect(refreshed[2].assignedToName).toBe('Ada CEO')

    const { Order } = await import('../server/models')
    const lateOrder = await Order.create({
      orderNumber: 'SKY-LATE-1',
      customerId: state.customerId,
      packageSnapshot: { name: 'Starter — 10 companies', companyCount: 10, amountMinor: 59900, currency: 'USD' },
      requirements: {},
      status: 'in_preparation',
      dueAt: new Date(Date.now() - 5 * 3600_000),
      timeline: [],
    })
    const { flagMissedDeliveryTargets } = await import('../server/services/support')
    const result = await flagMissedDeliveryTargets()
    expect(result.flagged).toBeGreaterThanOrEqual(1)
    const missed: any = await SupportCase.findOne({ orderId: lateOrder._id, category: 'missed_delivery_target' }).lean()
    expect(missed).toBeTruthy()
  })

  it('honours opt-outs deterministically, suppresses addresses, and blocks mail to them', async () => {
    const { Customer, Conversation, Message } = await import('../server/models')
    const customer = await Customer.create({ name: 'Opt Out Ltd', email: 'optout@example.com', source: 'inbound' })
    const conversation = await Conversation.create({ customerId: customer._id, subject: 'Sample', participantEmail: 'optout@example.com', status: 'waiting_us' })
    const inbound = await Message.create({
      conversationId: conversation._id,
      direction: 'inbound',
      from: 'optout@example.com',
      subject: 'Re: Sample',
      bodyText: 'Please unsubscribe me from your list.',
      status: 'received',
    })
    const { handleReplyJob } = await import('../server/services/conversations')
    const result = await handleReplyJob({ messageId: String(inbound._id) })
    expect(result.status).toBe('opted_out')
    const { SuppressionRecord } = await import('../server/models')
    expect(await SuppressionRecord.exists({ email: 'optout@example.com', active: true })).toBeTruthy()
    const closed: any = await Conversation.findById(conversation._id).lean()
    expect(closed.status).toBe('closed')
    expect(closed.followUpStopReason).toBe('opted_out')
    expect(await Message.countDocuments({ conversationId: conversation._id, direction: 'outbound' })).toBe(0)

    const { deliverOutboundEmail } = await import('../server/services/outbound')
    const mail = await deliverOutboundEmail({ to: 'optout@example.com', subject: 'Hello', text: 'Body', purpose: 'reply' })
    expect(mail.status).toBe('suppressed')

    // Test mode blocks recipients outside the allowlist.
    const blocked = await deliverOutboundEmail({ to: 'stranger@example.org', subject: 'Hello', text: 'Body', purpose: 'reply' })
    expect(blocked.status).toBe('blocked_test_mode')
  })

  it('creates encrypted backups, verifies restore tests, and detects tampered artifacts', async () => {
    const { runBackup, runRestoreTest } = await import('../server/services/backups')
    const backup = await runBackup('integration')
    expect(backup.status).toBe('succeeded')
    expect(backup.encryption).toBe('aes-256-gcm')
    expect(backup.checksum).toBeTruthy()
    expect(fs.existsSync(backup.location)).toBe(true)

    const restore = await runRestoreTest('integration')
    expect(restore.status).toBe('succeeded')
    expect(restore.verification.ok).toBe(true)
    expect(restore.verification.counts.users.actual).toBe(restore.verification.counts.users.expected)

    const original = fs.readFileSync(backup.location, 'utf8')
    fs.writeFileSync(backup.location, original.slice(0, -4) + 'AAAA')
    const tampered = await runRestoreTest('integration')
    expect(tampered.status).toBe('failed')
    fs.writeFileSync(backup.location, original)
  })

  it('runs integration checks and reports live readiness honestly in test mode', async () => {
    const checks = await api('POST', '/system/health/checks', { cookies: ceo.cookies, csrf: ceo.csrf })
    expect(checks.status).toBe(200)
    const byName = Object.fromEntries(checks.json.data.results.map((r: any) => [r.name, r.status]))
    expect(byName.ai_gateway).toBe('verified')
    expect(byName.searxng).toBe('verified')
    expect(byName.engine3).toBe('verified')
    expect(byName.engine4).toBe('verified')
    expect(byName.smtp).toBe('verified')
    expect(byName.paystack).toBe('verified')
    expect(byName.imap).toBe('error')

    const readiness = await api('GET', '/system/live-readiness', { cookies: ceo.cookies })
    expect(readiness.status).toBe(200)
    expect(readiness.json.data.ready).toBe(false)
    expect(readiness.json.data.checks.find((c: any) => c.id === 'mode').passed).toBe(false)

    const health = await api('GET', '/system/health', { cookies: ceo.cookies })
    expect(health.status).toBe(200)
    expect(health.json.data.database.ok).toBe(true)
    expect(Array.isArray(health.json.data.env)).toBe(true)
  })
})
