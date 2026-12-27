export const PROSPECT_STATUSES = [
  'discovered',
  'researching',
  'qualified',
  'rejected',
  'duplicate',
  'ready_for_conversation',
  'contacted',
  'responded',
  'opted_out',
] as const
export type ProspectStatus = (typeof PROSPECT_STATUSES)[number]

export const PROSPECT_TRANSITIONS: Record<ProspectStatus, ProspectStatus[]> = {
  discovered: ['researching', 'qualified', 'rejected', 'duplicate'],
  researching: ['qualified', 'rejected'],
  qualified: ['ready_for_conversation', 'rejected'],
  ready_for_conversation: ['contacted', 'rejected', 'opted_out'],
  contacted: ['responded', 'opted_out', 'rejected'],
  responded: ['opted_out', 'contacted'],
  rejected: [],
  duplicate: [],
  opted_out: [],
}

export const DEAL_STATUSES = [
  'open',
  'requirements_gathered',
  'quote_pending_approval',
  'offer_presented',
  'agreed',
  'converted',
  'declined',
  'expired',
] as const
export type DealStatus = (typeof DEAL_STATUSES)[number]

export const DEAL_TRANSITIONS: Record<DealStatus, DealStatus[]> = {
  open: ['requirements_gathered', 'declined', 'expired'],
  requirements_gathered: ['quote_pending_approval', 'offer_presented', 'declined', 'expired'],
  quote_pending_approval: ['offer_presented', 'declined', 'expired'],
  offer_presented: ['agreed', 'declined', 'expired'],
  agreed: ['converted'],
  converted: [],
  declined: [],
  expired: [],
}

export const ORDER_STATUSES = [
  'pending_payment',
  'paid',
  'in_preparation',
  'research_completed',
  'report_ready',
  'delivered',
  'needs_review',
  'cancelled',
] as const
export type OrderStatus = (typeof ORDER_STATUSES)[number]

export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: ['paid', 'cancelled'],
  paid: ['in_preparation', 'needs_review', 'cancelled'],
  in_preparation: ['research_completed', 'needs_review'],
  research_completed: ['report_ready', 'needs_review'],
  report_ready: ['delivered', 'needs_review'],
  delivered: [],
  needs_review: ['in_preparation', 'research_completed', 'report_ready', 'delivered', 'cancelled'],
  cancelled: [],
}

export const PAYMENT_ATTEMPT_STATUSES = [
  'initialized',
  'pending',
  'verified',
  'failed',
  'abandoned',
  'mismatch',
  'cancelled',
] as const

export const researchCompletedStatuses = ['completed', 'partial', 'succeeded'] as const
export const researchFailedStatuses = ['failed', 'error', 'cancelled', 'rejected'] as const

export const SUPPORT_CASE_STATUSES = [
  'new',
  'assigned',
  'in_progress',
  'waiting_for_customer',
  'waiting_for_internal_action',
  'escalated',
  'resolved',
  'closed',
  'reopened',
] as const
export type SupportCaseStatus = (typeof SUPPORT_CASE_STATUSES)[number]

export const SUPPORT_CASE_CATEGORIES = [
  'payment_dispute',
  'payment_amount_mismatch',
  'duplicate_payment',
  'refund_request',
  'cancellation_request',
  'payment_verification_issue',
  'payment_completion_help',
  'customer_complaint',
  'research_quality_issue',
  'research_failure',
  'delivery_failure',
  'missed_delivery_target',
  'report_issue',
  'unmatched_email',
  'delivery_failed_email',
  'other',
] as const

export const SUPPORT_PRIORITIES = ['low', 'normal', 'high', 'critical'] as const

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled'] as const

export const AGENT_KEYS = [
  'central_manager',
  'personal_assistant',
  'prospecting',
  'conversation',
  'sales',
  'order_preparation',
] as const
export type AgentKey = (typeof AGENT_KEYS)[number]

export const EVENT_TYPES = [
  'prospect.qualified',
  'conversation.reply_received',
  'deal.agreed',
  'order.created',
  'payment.initialized',
  'payment.webhook_received',
  'payment.verified',
  'order.research_started',
  'research.completed',
  'report.generated',
  'report.quality_check_passed',
  'delivery.sent',
  'support_case.created',
  'support_case.assigned',
  'support_case.escalated',
  'support_case.resolved',
] as const

export function canTransition<T extends string>(map: Record<T, T[]>, from: T, to: T): boolean {
  return (map[from] ?? []).includes(to)
}

export const ACTIVE_ORDER_STATUSES: OrderStatus[] = [
  'paid',
  'in_preparation',
  'research_completed',
  'report_ready',
]

export const OPEN_SUPPORT_STATUSES: SupportCaseStatus[] = [
  'new',
  'assigned',
  'in_progress',
  'waiting_for_customer',
  'waiting_for_internal_action',
  'escalated',
  'reopened',
]
