import { EmployeeWorkRecord, Role, User } from '../models'
import {
  CEO_ONLY_PERMISSIONS,
  EMPLOYEE_ROLES,
  ROLE_DEFAULTS,
  sanitizeRolePermissions,
} from '../core/permissions'
import { ConflictError, NotFoundError, ValidationError } from '../core/errors'
import { hashPassword, randomToken } from '../core/crypto'
import { validatePassword } from './auth'
import { nextEmployeeCode } from './counters'
import { audit } from './audit'
import { revokeUserSessions } from './auth'

export interface Actor {
  id: string
  name: string
}

function generateTempPassword(): string {
  const sets = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!@#$%^&*']
  const chars = [
    ...sets.map((s) => s[Math.floor(Math.random() * s.length)]),
    ...Array.from({ length: 10 }, () => sets[Math.floor(Math.random() * 3)][Math.floor(Math.random() * sets[Math.floor(Math.random() * 3)].length)]),
  ]
  // Shuffle deterministically enough for a temporary credential.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 14).join('')}`
}

function safeUser(user: any) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    roleName: ROLE_DEFAULTS[user.role]?.name ?? user.role,
    permissions: user.role === 'ceo' ? ['*'] : user.permissions,
    status: user.status,
    employeeCode: user.employeeCode,
    totpEnabled: !!user.totpEnabled,
    totpEnrolledAt: user.totpEnrolledAt,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  }
}

export async function listEmployees() {
  const users = await User.find({ role: { $ne: 'ceo' } }).sort({ createdAt: 1 }).lean()
  return (users as any[]).map(safeUser)
}

export async function getEmployee(id: string) {
  const user = await User.findById(id).lean() as any
  if (!user) throw new NotFoundError('Employee not found')
  return safeUser(user)
}

export async function createEmployee(
  actor: Actor,
  input: { name: string; email: string; role: string; permissions?: string[]; temporaryPassword?: string },
) {
  const name = (input.name ?? '').trim()
  const email = (input.email ?? '').trim().toLowerCase()
  if (name.length < 2) throw new ValidationError('Employee name is required')
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ValidationError('A valid work email is required')
  if (!EMPLOYEE_ROLES.includes(input.role)) {
    throw new ValidationError(`Role must be one of: ${EMPLOYEE_ROLES.join(', ')}`)
  }
  const requested = input.permissions ?? ROLE_DEFAULTS[input.role].permissions
  const { allowed, rejected } = sanitizeRolePermissions(requested)
  if (rejected.length > 0) {
    throw new ValidationError(`These permissions cannot be granted to an employee role: ${rejected.join(', ')}`)
  }
  const temporaryPassword = input.temporaryPassword ?? generateTempPassword()
  if (input.temporaryPassword) validatePassword(input.temporaryPassword)

  let user: any
  try {
    user = await User.create({
      name,
      email,
      role: input.role,
      permissions: allowed,
      status: 'active',
      employeeCode: await nextEmployeeCode(),
      passwordHash: hashPassword(temporaryPassword),
      totpEnabled: false,
      createdBy: actor.id,
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ConflictError('An account with this email already exists')
    throw err
  }
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'employee.created',
    entityType: 'user',
    entityId: String(user._id),
    summary: `Created employee ${name} (${input.role})`,
    metadata: { permissions: allowed },
  })
  return { employee: safeUser(user), temporaryPassword }
}

export async function updateEmployee(
  actor: Actor,
  id: string,
  input: { name?: string; role?: string; permissions?: string[] },
) {
  const user = await User.findById(id)
  if (!user) throw new NotFoundError('Employee not found')
  if (user.role === 'ceo') throw new ValidationError('The CEO account cannot be modified here')
  if (input.name !== undefined) {
    if (input.name.trim().length < 2) throw new ValidationError('Employee name is required')
    user.name = input.name.trim()
  }
  let permissionsChanged = false
  if (input.role !== undefined && input.role !== user.role) {
    if (!EMPLOYEE_ROLES.includes(input.role)) throw new ValidationError(`Role must be one of: ${EMPLOYEE_ROLES.join(', ')}`)
    user.role = input.role
    user.permissions = sanitizeRolePermissions(input.permissions ?? ROLE_DEFAULTS[input.role].permissions).allowed
    permissionsChanged = true
  } else if (input.permissions !== undefined) {
    const { allowed, rejected } = sanitizeRolePermissions(input.permissions)
    if (rejected.length > 0) throw new ValidationError(`These permissions cannot be granted to an employee role: ${rejected.join(', ')}`)
    user.permissions = allowed
    permissionsChanged = true
  }
  await user.save()
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: permissionsChanged ? 'employee.permissions.updated' : 'employee.updated',
    entityType: 'user',
    entityId: String(user._id),
    summary: `Updated employee ${user.name}`,
    metadata: { role: user.role, permissions: user.permissions },
  })
  return safeUser(user.toObject())
}

export async function setEmployeeStatus(actor: Actor, id: string, status: 'active' | 'suspended' | 'deactivated') {
  const user = await User.findById(id)
  if (!user) throw new NotFoundError('Employee not found')
  if (user.role === 'ceo') throw new ValidationError('The CEO account cannot be suspended or deactivated')
  if (user.status === status) return safeUser(user.toObject())
  user.status = status
  await user.save()
  if (status !== 'active') await revokeUserSessions(String(user._id))
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: `employee.${status}`,
    entityType: 'user',
    entityId: String(user._id),
    summary: `Employee ${user.name} marked ${status}${status !== 'active' ? '; sessions revoked' : ''}`,
  })
  return safeUser(user.toObject())
}

export async function resetEmployeePassword(actor: Actor, id: string) {
  const user = await User.findById(id)
  if (!user) throw new NotFoundError('Employee not found')
  if (user.role === 'ceo') throw new ValidationError('Use account settings to change the CEO password')
  const temporaryPassword = generateTempPassword()
  user.passwordHash = hashPassword(temporaryPassword)
  await user.save()
  await revokeUserSessions(String(user._id))
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'employee.password.reset',
    entityType: 'user',
    entityId: String(user._id),
    summary: `Reset password for ${user.name}; sessions revoked`,
  })
  return { temporaryPassword }
}

export async function revokeEmployeeSessions(actor: Actor, id: string) {
  const user = await User.findById(id).lean() as any
  if (!user) throw new NotFoundError('Employee not found')
  await revokeUserSessions(String(user._id))
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'employee.sessions.revoked',
    entityType: 'user',
    entityId: String(user._id),
    summary: `Revoked sessions for ${user.name}`,
  })
}

export async function getEmployeeHistory(employeeId: string, limit = 100) {
  return EmployeeWorkRecord.find({ employeeId }).sort({ createdAt: -1 }).limit(limit).lean()
}

export async function listRoles() {
  const roles = await Role.find({}).sort({ key: 1 }).lean()
  return (roles as any[]).map((r) => ({
    key: r.key,
    name: r.name,
    description: r.description,
    permissions: r.permissions,
    system: !!r.system,
    ceo: r.key === 'ceo',
  }))
}

export async function updateRolePermissions(actor: Actor, key: string, permissions: string[]) {
  if (key === 'ceo') throw new ValidationError('The CEO role always has full access and cannot be edited')
  const role = await Role.findOne({ key })
  if (!role) throw new NotFoundError('Role not found')
  const { allowed, rejected } = sanitizeRolePermissions(permissions)
  if (rejected.length > 0) {
    throw new ValidationError(
      `These permissions are CEO-only or unknown and cannot be delegated: ${rejected.join(', ')}`,
    )
  }
  role.permissions = allowed
  role.updatedBy = actor.id
  await role.save()
  const result = await User.updateMany({ role: key }, { $set: { permissions: allowed } })
  await audit({
    actorType: 'user',
    actorId: actor.id,
    actorName: actor.name,
    action: 'role.permissions.updated',
    entityType: 'role',
    entityId: key,
    summary: `Updated permissions for role ${key}; applied to ${result.modifiedCount} employee(s)`,
    metadata: { permissions: allowed, ceoOnlyBlocked: CEO_ONLY_PERMISSIONS.length },
  })
  return { key, permissions: allowed, updatedUsers: result.modifiedCount }
}

export { safeUser }
