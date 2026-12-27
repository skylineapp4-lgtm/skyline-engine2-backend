import fs from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootHarness } from './helpers/harness'
import { samplePdfBytes } from './helpers/stubs'

const suite = process.env.MONGODB_URI || fs.existsSync('.env.development.local') ? describe : describe.skip

suite('Integration: live order pipeline, quality gates and mode guards', () => {
  let h: Awaited<ReturnType<typeof bootHarness>>
  const actor = { id: 'pipeline-actor', name: 'Pipeline CEO' }

  beforeAll(async () => {
    h = await bootHarness({ live: true })
  }, 240_000)

  afterAll(async () => {
    if (h) await h.teardown()
  }, 120_000)

  async function verifiedOrder(orderNumber: string, count: number, status: any = 'paid') {
    const { Customer, Order, Payment } = await import('../server/models')
    const customer = await Customer.findOneAndUpdate(
      { email: 'gate@example.com' },
      { $setOnInsert: { name: 'Gate Buyer', email: 'gate@example.com', source: 'manual' } },
      { upsert: true, returnDocument: 'after' },
    )
    const order: any = await Order.create({
      orderNumber,
      customerId: customer!._id,
      packageSnapshot: { name: `Test ${count} companies`, companyCount: count, amountMinor: 100000, currency: 'USD' },
      requirements: { industries: ['robotics'], geographies: ['United Kingdom'], targetProfile: '', notes: '', scope: '' },
      status,
      paidAt: new Date(),
      timeline: [],
      dueAt: new Date(Date.now() + 72 * 3600_000),
    })
    const payment = await Payment.create({
      orderId: order._id,
      customerId: customer!._id,
      reference: `ref-${orderNumber}-${Date.now()}`,
      providerTransactionId: `txn-${orderNumber}-${Date.now()}`,
      amountMinor: 100000,
      currency: 'USD',
      mode: 'live',
    })
    await Order.updateOne({ _id: order._id }, { $set: { paymentId: payment._id } })
    return { order, customer: customer!, payment }
  }

  it('runs a verified payment through research, report, quality gates and email delivery', async () => {
    const { Customer, Order, PaymentAttempt, ResearchJob, Report, Delivery, EventRecord, JobRecord } = await import('../server/models')
    const { createPackage, createManualDeal, recordManualAgreement } = await import('../server/services/sales')
    const { verifyPaymentByReference } = await import('../server/services/payments')
    const { pollResearchJob, pollReportJob } = await import('../server/services/research')

    const customer = await Customer.create({ name: 'Pipeline Buyer', email: 'pipeline@example.com', source: 'manual' })
    await createPackage(actor, { key: 'growth-25', name: 'Growth — 25 companies', companyCount: 25, amountMinor: 249900, currency: 'USD' })
    const deal = await createManualDeal(actor, { customerId: String(customer._id), packageKey: 'growth-25' })
    await recordManualAgreement(actor, String(deal._id), { agreementText: 'Accepted: 25 companies at $2,499.' })
    await h.drainJobs()

    const order: any = await Order.findOne({ customerId: customer._id }).sort({ createdAt: -1 })
    expect(order).toBeTruthy()
    expect(order.status).toBe('pending_payment')
    const attempt: any = await PaymentAttempt.findOne({ orderId: order._id }).lean()
    expect(attempt?.mode).toBe('live')
    expect(h.stub.state.paystack.get(attempt.reference)?.amount).toBe(249900)

    // Live payment link email was actually sent.
    const linkMail = h.stub.state.smtpMessages.find((m) => m.to.includes('pipeline@example.com') && m.subject.includes(order.orderNumber))
    expect(linkMail).toBeTruthy()

    // Provider confirms payment; verification is server-side.
    h.stub.state.paystack.get(attempt.reference)!.status = 'success'
    const verified = await verifyPaymentByReference(attempt.reference, { source: 'webhook:charge.success' })
    expect(verified.status).toBe('verified')
    await h.drainJobs()

    let refreshed: any = await Order.findById(order._id).lean()
    expect(['paid', 'in_preparation']).toContain(refreshed.status)
    const researchJob: any = await ResearchJob.findOne({ orderId: order._id })
    expect(researchJob).toBeTruthy()
    expect(researchJob.engine3JobId).toBeTruthy()
    expect(h.stub.state.aiCalls).toBeGreaterThanOrEqual(1)

    const polled = await pollResearchJob({ researchJobId: String(researchJob._id), round: 1 })
    expect(polled.status).toBe('completed')
    const afterResearch: any = await ResearchJob.findById(researchJob._id).lean()
    expect(afterResearch.status).toBe('completed')
    expect(afterResearch.validation.passed).toBe(true)
    expect(afterResearch.result.companies).toHaveLength(25)
    await h.drainJobs()

    const report: any = await Report.findOne({ orderId: order._id, type: 'order' })
    expect(report).toBeTruthy()
    expect(report.status).toBe('generating')
    const polledReport = await pollReportJob({ reportId: String(report._id), round: 1 })
    expect(polledReport.status).toBe('quality_passed')
    await h.drainJobs()

    refreshed = await Order.findById(order._id).lean()
    expect(refreshed.status).toBe('delivered')
    expect(refreshed.deliveredAt).toBeTruthy()
    const delivery: any = await Delivery.findOne({ orderId: order._id, type: 'report' }).sort({ createdAt: -1 }).lean()
    expect(delivery.status).toBe('sent')
    expect(delivery.providerMessageId).toBeTruthy()

    const reportMail = h.stub.state.smtpMessages.find((m) => m.to.includes('pipeline@example.com') && m.attachments.length > 0)
    expect(reportMail).toBeTruthy()
    expect(reportMail!.attachments[0]).toMatch(/\.pdf$/i)

    const finalReport: any = await Report.findById(report._id).lean()
    expect(finalReport.artifact.sha256).toBeTruthy()
    expect(finalReport.artifact.sizeBytes).toBeGreaterThan(1000)
    expect(finalReport.quality.passed).toBe(true)
    expect((await Report.findById(report._id).select('+artifact.bytes').lean()) as any).toBeTruthy()

    const postFollowUp: any = await JobRecord.findOne({ idempotencyKey: `followup.post:${order._id}` }).lean()
    expect(postFollowUp?.status).toBe('queued')
    const events: any[] = await EventRecord.find({
      idempotencyKey: { $in: [`payment.verified:${attempt.reference}`, `research.completed:${researchJob._id}`] },
    }).lean()
    expect(events).toHaveLength(2)
    expect(events.every((e) => e.status === 'dispatched')).toBe(true)
  })

  it('refuses to prepare unpaid orders and blocks when research or report quality gates fail', async () => {
    const { Order, ResearchJob, Report, Delivery, SupportCase } = await import('../server/models')
    const { startOrderPreparation, pollResearchJob, pollReportJob } = await import('../server/services/research')

    // Paid flag without a verified payment record.
    const { Customer } = await import('../server/models')
    const customer = await Customer.create({ name: 'Unpaid Co', email: 'unpaid@example.com' })
    const unpaid: any = await Order.create({
      orderNumber: 'SKY-UNPAID-1',
      customerId: customer._id,
      packageSnapshot: { name: 'Test 25 companies', companyCount: 25, amountMinor: 100000, currency: 'USD' },
      requirements: {},
      status: 'paid',
      timeline: [],
    })
    await expect(startOrderPreparation(String(unpaid._id))).rejects.toThrow(/no verified payment/i)

    // Research returns the wrong company count.
    const { order: shortOrder } = await verifiedOrder('SKY-SHORT-1', 25)
    const shortJob: any = await ResearchJob.create({
      orderId: shortOrder._id,
      status: 'submitted',
      engine3JobId: 'e3-short',
      attempts: 1,
      request: { companyCount: 25, brief: {} },
      submittedAt: new Date(),
    })
    h.stub.state.engine3Jobs.set('e3-short', {
      status: 'completed',
      output: {
        companies: [
          { name: 'Only One', website: 'https://one.example', sources: ['https://s.example/1'] },
          { name: 'Only Two', website: 'https://two.example', sources: ['https://s.example/2'] },
          { name: 'Only Three', website: 'https://three.example', sources: ['https://s.example/3'] },
        ],
      },
    })
    const shortResult = await pollResearchJob({ researchJobId: String(shortJob._id), round: 1 })
    expect(shortResult.status).toBe('quality_failed')
    const shortAfter: any = await ResearchJob.findById(shortJob._id).lean()
    expect(shortAfter.status).toBe('needs_review')
    expect(shortAfter.validation.passed).toBe(false)
    expect((await Order.findById(shortOrder._id).lean())!.status).toBe('needs_review')
    expect(await Report.exists({ orderId: shortOrder._id })).toBeFalsy()
    expect(await SupportCase.exists({ orderId: shortOrder._id, category: 'research_quality_issue' })).toBeTruthy()

    // Research engine reports failure.
    const { order: failedOrder } = await verifiedOrder('SKY-RESEARCH-FAIL-1', 10)
    const failedJob: any = await ResearchJob.create({
      orderId: failedOrder._id,
      status: 'submitted',
      engine3JobId: 'e3-fail',
      attempts: 1,
      request: { companyCount: 10, brief: {} },
    })
    h.stub.state.engine3Jobs.set('e3-fail', { status: 'failed', output: null, error: 'engine crashed' })
    const failedResult = await pollResearchJob({ researchJobId: String(failedJob._id), round: 1 })
    expect(failedResult.status).toBe('failed')
    expect(await SupportCase.exists({ orderId: failedOrder._id, category: 'research_failure' })).toBeTruthy()

    // Report artifact is not a valid PDF.
    const { order: badReportOrder } = await verifiedOrder('SKY-BAD-REPORT-1', 10, 'research_completed')
    await ResearchJob.create({
      orderId: badReportOrder._id,
      status: 'completed',
      engine3JobId: 'e3-done',
      attempts: 1,
      request: { companyCount: 10, brief: {} },
      result: { companies: Array.from({ length: 10 }, (_, i) => ({ name: `Co ${i}`, website: `https://c${i}.example`, sources: ['https://s.example/x'] })) },
    })
    const badReport: any = await Report.create({ orderId: badReportOrder._id, type: 'order', status: 'generating', engine4ReportId: 'e4-bad', attempts: 1 })
    h.stub.state.engine4Reports.set('e4-bad', {
      status: 'completed',
      output: { pdf_base64: Buffer.from('this is definitely not a pdf ' + 'x'.repeat(3000)).toString('base64') },
    })
    const badResult = await pollReportJob({ reportId: String(badReport._id), round: 1 })
    expect(badResult.status).toBe('quality_failed')
    expect((await Report.findById(badReport._id).lean())!.status).toBe('quality_failed')
    expect((await Order.findById(badReportOrder._id).lean())!.status).toBe('needs_review')
    expect(await SupportCase.exists({ orderId: badReportOrder._id, category: 'report_issue' })).toBeTruthy()
    expect(await Delivery.exists({ orderId: badReportOrder._id })).toBeFalsy()
  })

  it('applies test-mode restrictions, live-mode activation guard, and suppression on delivery', async () => {
    const { Order, Report, Delivery, PaymentAttempt } = await import('../server/models')
    const { startOrderPreparation, sendOrderDeliveryJob } = await import('../server/services/research')
    const { initializeOrderPayment } = await import('../server/services/payments')
    const { deliverOutboundEmail, addSuppression } = await import('../server/services/outbound')
    const { setSetting } = await import('../server/services/settings')

    // Live guard: removing activation blocks payments and outbound mail (fail closed).
    await setSetting('liveActivation', null)
    const { order: guardOrder } = await verifiedOrder('SKY-GUARD-1', 10, 'pending_payment')
    await expect(initializeOrderPayment(String(guardOrder._id), { actor: 'test' })).rejects.toThrow(/Payments are blocked/i)
    await expect(deliverOutboundEmail({ to: 'pipeline@example.com', subject: 'x', text: 'x', purpose: 'reply' })).rejects.toThrow(/Live sending is blocked/i)
    await setSetting('liveActivation', { approvedBy: 'integration', approvedAt: new Date(), attestations: { testsPassed: true, e2ePassed: true } })
    const { attempt } = await initializeOrderPayment(String(guardOrder._id), { actor: 'test' })
    expect(attempt.mode).toBe('live')

    // Test mode: preparation skipped and report delivery blocked.
    const previousMode = process.env.SKYLINE_MODE
    process.env.SKYLINE_MODE = 'test'
    try {
      const { order: testOrder } = await verifiedOrder('SKY-TESTMODE-1', 10, 'paid')
      const prep = await startOrderPreparation(String(testOrder._id))
      expect(prep.status).toBe('skipped_test_mode')
      const afterPrep: any = await Order.findById(testOrder._id).lean()
      expect(afterPrep.reviewReason).toMatch(/Test mode/i)

      const { order: readyOrder } = await verifiedOrder('SKY-TESTMODE-2', 10, 'report_ready')
      const pdf = samplePdfBytes()
      await Report.create({
        orderId: readyOrder._id,
        type: 'order',
        status: 'quality_passed',
        artifact: { bytes: pdf, sizeBytes: pdf.length, sha256: 'x', mimeType: 'application/pdf', fileName: 'report.pdf' },
      })
      const deliveryResult = await sendOrderDeliveryJob({ orderId: String(readyOrder._id) })
      expect(deliveryResult.status).toBe('blocked_test_mode')
      const blockedDelivery: any = await Delivery.findOne({ orderId: readyOrder._id, type: 'report' }).lean()
      expect(blockedDelivery.status).toBe('blocked_test_mode')
      expect((await Order.findById(readyOrder._id).lean())!.status).toBe('report_ready')
    } finally {
      process.env.SKYLINE_MODE = previousMode
    }
    expect(process.env.SKYLINE_MODE).toBe('live')

    // Suppressed recipients never receive the report.
    const { order: suppressedOrder, customer } = await verifiedOrder('SKY-SUPPRESSED-1', 10, 'report_ready')
    const pdf = samplePdfBytes()
    await Report.create({
      orderId: suppressedOrder._id,
      type: 'order',
      status: 'quality_passed',
      artifact: { bytes: pdf, sizeBytes: pdf.length, sha256: 'x', mimeType: 'application/pdf', fileName: 'report.pdf' },
    })
    await addSuppression(customer.email, { source: 'manual', reason: 'test suppression' })
    const suppressedResult = await sendOrderDeliveryJob({ orderId: String(suppressedOrder._id) })
    expect(suppressedResult.status).toBe('suppressed')
    const suppressedDelivery: any = await Delivery.findOne({ orderId: suppressedOrder._id, type: 'report' }).lean()
    expect(suppressedDelivery.status).toBe('suppressed')
    expect((await Order.findById(suppressedOrder._id).lean())!.status).toBe('report_ready')

    // Pending attempts exist in the database after the guard re-enabled.
    expect(await PaymentAttempt.countDocuments({ orderId: guardOrder._id })).toBe(1)
  })
})
