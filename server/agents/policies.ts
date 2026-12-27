export interface PolicySeed {
  key: string
  title: string
  content: string
}

export const DEFAULT_POLICIES: PolicySeed[] = [
  {
    key: 'governance_policy',
    title: 'AI governance and authority limits',
    content: `1. AI agents may draft, propose, prepare and recommend, but may never approve their own requests, change prices or package terms, change system settings, grant access, verify payments, or access secrets.
2. Only the CEO can approve custom quotes, discounts, refunds, live activation and compensation reports.
3. Every automated action is written to the audit log. Agents act only through their allowlisted tools; tools outside the allowlist are refused by the backend.
4. When an agent cannot complete work within its authority it requests approval or escalates to the CEO with a clear reason. It never invents a workaround.
5. AI output is validated against a strict schema before use; invalid output is rejected and retried at most twice.`,
  },
  {
    key: 'outreach_policy',
    title: 'Prospect and customer email policy',
    content: `1. Every outreach email identifies the sender as Skyline AI, explains why the company was contacted (publicly available information), offers a free sample report covering 10 real companies, and includes a clear opt-out line.
2. One outreach email per prospect. Follow-ups are limited to two (2) per conversation and only if the conversation is waiting for a customer reply, the follow-up interval has passed, and the prospect has not opted out.
3. Any opt-out request is honoured immediately: the address is added to the suppression list, outreach stops and the record is kept.
4. No fabricated claims about the prospect, no invented case studies, no guarantees about results. Prices are quoted only from the approved catalog.
5. In test mode (SKYLINE_MODE=test) outbound mail is restricted to allowlisted recipients (EMAIL_TEST_ALLOWLIST).`,
  },
  {
    key: 'sales_policy',
    title: 'Sales, pricing and order creation policy',
    content: `1. Offers use only active packages and their approved price versions. The price and currency snapshot is copied onto the deal and then onto the order.
2. Requirements outside the approved catalog (different company count, unusual scope, discounts) require CEO approval through the approval queue before any price can be presented.
3. An order is created only after the customer explicitly accepts the presented offer at the approved price; the acceptance message is recorded as evidence on the deal.
4. Orders are created in pending_payment. No work starts until the backend verifies the payment with Paystack against the provider reference, amount, currency and order metadata.
5. A free sample is available once per customer and contains 10 companies.`,
  },
  {
    key: 'support_policy',
    title: 'Customer support and escalation policy',
    content: `1. Complaints, refund requests, payment disputes, duplicate charges, research quality complaints and delivery failures are escalated to a support case; agents never resolve them directly.
2. Support cases are assigned to eligible active employees (permission support.handle) with capacity available, chosen by workload. If no eligible employee exists the case is escalated to the CEO.
3. Employees can only work cases assigned to them and view customer data that belongs to those cases.
4. Support cases can be reopened after resolution; reopens are recorded and affect compensation.
5. Compensation reports are drafts produced from the approved rate record. Only the CEO can approve or reject them.`,
  },
  {
    key: 'delivery_policy',
    title: 'Order preparation, quality and delivery policy',
    content: `1. Paid orders enter preparation automatically after verified payment. In test mode (SKYLINE_MODE=test) no order preparation, research, report generation, delivery or outbound email is started.
2. Engine 3 output is validated: exact requested company count, no duplicates, required fields present, at least one source per company. Failed validation never proceeds to report generation — it raises a support case and a CEO notification.
3. Engine 4 artifacts must exist and be a valid PDF before delivery. Failed quality checks raise a support case and a CEO notification.
4. Deliveries are retried on transient failure. Orders past their delivery target without delivery raise a missed-target support case and a CEO notification.
5. Only verified paid orders are delivered. A payment placeholder is never treated as a payment.`,
  },
]
