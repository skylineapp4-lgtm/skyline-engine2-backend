export interface PermissionSpec {
  key: string
  label: string
  group: string
  ceoOnly?: boolean
}

export const PERMISSIONS: PermissionSpec[] = [
  { key: 'overview.read', label: 'View business overview', group: 'Dashboard' },
  { key: 'analytics.read', label: 'View analytics', group: 'Dashboard' },
  { key: 'health.read', label: 'View system health', group: 'System' },

  { key: 'agents.read', label: 'View AI agents', group: 'AI command centre' },
  { key: 'agents.manage', label: 'Manage AI agents and pause controls', group: 'AI command centre' },
  { key: 'agents.chat', label: 'Message AI agents', group: 'AI command centre' },
  { key: 'tasks.manage', label: 'Assign and manage agent tasks', group: 'AI command centre' },
  { key: 'approvals.read', label: 'View approval queue', group: 'AI command centre' },
  { key: 'approvals.decide', label: 'Decide approval requests', group: 'AI command centre', ceoOnly: true },

  { key: 'prospects.read', label: 'View prospects', group: 'Sales pipeline' },
  { key: 'prospects.manage', label: 'Manage prospects and prospecting runs', group: 'Sales pipeline' },
  { key: 'customers.read', label: 'View customers', group: 'Sales pipeline' },
  { key: 'customers.manage', label: 'Create and update customers', group: 'Sales pipeline' },
  { key: 'conversations.read', label: 'View conversations and messages', group: 'Sales pipeline' },
  { key: 'conversations.reply', label: 'Send customer email replies', group: 'Sales pipeline' },
  { key: 'deals.read', label: 'View deals', group: 'Sales pipeline' },
  { key: 'deals.manage', label: 'Create and confirm deals', group: 'Sales pipeline' },
  { key: 'pricing.manage', label: 'Manage packages and price versions', group: 'Sales pipeline' },

  { key: 'orders.read', label: 'View orders', group: 'Orders & delivery' },
  { key: 'orders.manage', label: 'Create and operate orders', group: 'Orders & delivery' },
  { key: 'payments.read', label: 'View payments and attempts', group: 'Orders & delivery' },
  { key: 'payments.manage', label: 'Initialize and reconcile payments', group: 'Orders & delivery' },
  { key: 'research.read', label: 'View research jobs and reports', group: 'Orders & delivery' },
  { key: 'deliveries.manage', label: 'Retry report delivery', group: 'Orders & delivery' },

  { key: 'support.read', label: 'View support cases', group: 'Support' },
  { key: 'support.handle', label: 'Eligible to be assigned support cases', group: 'Support' },
  { key: 'support.update_assigned', label: 'Work assigned support cases', group: 'Support' },
  { key: 'support.assign', label: 'Assign and reassign support cases', group: 'Support' },
  { key: 'support.create', label: 'Open support cases', group: 'Support' },

  { key: 'employees.read', label: 'View employee accounts and history', group: 'People' },
  { key: 'employees.manage', label: 'Create, suspend and edit employees', group: 'People', ceoOnly: true },
  { key: 'roles.manage', label: 'Manage roles and permissions', group: 'People', ceoOnly: true },
  { key: 'compensation.read', label: 'View compensation reports', group: 'People' },
  { key: 'compensation.manage', label: 'Configure rates and approve compensation', group: 'People', ceoOnly: true },
  { key: 'messages.read_all', label: 'View all direct message threads', group: 'People', ceoOnly: true },
  { key: 'messages.send_ceo', label: 'Start CEO messaging threads and groups', group: 'People', ceoOnly: true },
  { key: 'messages.read_own', label: 'Use direct messages', group: 'People' },

  { key: 'settings.read', label: 'View system settings', group: 'System', ceoOnly: true },
  { key: 'settings.manage', label: 'Change system settings and activation', group: 'System', ceoOnly: true },
  { key: 'integrations.manage', label: 'Run integration checks', group: 'System', ceoOnly: true },
  { key: 'audit.read', label: 'View audit history', group: 'System', ceoOnly: true },
  { key: 'memory.read', label: 'Read shared business knowledge', group: 'Knowledge' },
  { key: 'memory.manage', label: 'Write and approve memory records and policies', group: 'Knowledge', ceoOnly: true },
  { key: 'knowledge.notice.read', label: 'View policies and business notices', group: 'Knowledge' },
  { key: 'backups.manage', label: 'Run backups and restore tests', group: 'System', ceoOnly: true },
  { key: 'jobs.manage', label: 'Inspect and retry background jobs', group: 'System', ceoOnly: true },
]

export const ALL_PERMISSION_KEYS = PERMISSIONS.map((p) => p.key)

export const ROLE_DEFAULTS: Record<string, { name: string; description: string; permissions: string[] }> = {
  ceo: {
    name: 'Chief Executive Officer',
    description: 'Full authority over Skyline configuration, people, finances and AI operations.',
    permissions: ['*'],
  },
  support_specialist: {
    name: 'Support Specialist',
    description: 'Handles assigned customer support cases, payment and delivery exceptions, and customer replies for assigned cases.',
    permissions: [
      'support.read',
      'support.handle',
      'support.update_assigned',
      'support.create',
      'customers.read',
      'conversations.read',
      'conversations.reply',
      'orders.read',
      'payments.read',
      'messages.read_own',
      'memory.read',
      'knowledge.notice.read',
      'compensation.read',
    ],
  },
  delivery_coordinator: {
    name: 'Delivery Coordinator',
    description: 'Handles assigned cases involving research quality, report delivery problems and missed delivery targets.',
    permissions: [
      'support.read',
      'support.handle',
      'support.update_assigned',
      'support.create',
      'customers.read',
      'conversations.read',
      'conversations.reply',
      'orders.read',
      'payments.read',
      'research.read',
      'deliveries.manage',
      'messages.read_own',
      'memory.read',
      'knowledge.notice.read',
      'compensation.read',
    ],
  },
}

export const EMPLOYEE_ROLES = Object.keys(ROLE_DEFAULTS).filter((k) => k !== 'ceo')

export function can(permissions: string[], required: string): boolean {
  if (!required) return true
  if (permissions.includes('*')) return true
  if (permissions.includes(required)) return true
  // Area-scoped reads imply nothing else; matching is exact.
  return false
}

export function canAny(permissions: string[], required: string[]): boolean {
  return required.some((p) => can(permissions, p))
}

/** Permissions that can never be delegated to an employee role. */
export const CEO_ONLY_PERMISSIONS = PERMISSIONS.filter((p) => p.ceoOnly).map((p) => p.key)

export function sanitizeRolePermissions(requested: string[]): { allowed: string[]; rejected: string[] } {
  const allowed: string[] = []
  const rejected: string[] = []
  for (const perm of requested) {
    if (CEO_ONLY_PERMISSIONS.includes(perm) || !ALL_PERMISSION_KEYS.includes(perm)) rejected.push(perm)
    else allowed.push(perm)
  }
  return { allowed: Array.from(new Set(allowed)), rejected }
}
