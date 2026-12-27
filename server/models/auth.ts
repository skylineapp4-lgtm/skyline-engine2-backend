import { Schema, model, models, type Model } from 'mongoose'

const opts = { timestamps: true, versionKey: false } as const

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true },
    passwordHash: { type: String, required: true },
    role: { type: String, required: true, default: 'support_specialist' },
    permissions: { type: [String], default: [] },
    status: { type: String, enum: ['active', 'suspended', 'deactivated'], default: 'active' },
    employeeCode: { type: String, default: null },
    totpEnabled: { type: Boolean, default: false },
    totpEnrolledAt: { type: Date, default: null },
    failedLoginAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
    timezone: { type: String, default: 'UTC' },
    createdBy: { type: String, default: null },
  },
  opts,
)
export const User = models.User || model('User', userSchema)

const roleSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    permissions: { type: [String], default: [] },
    system: { type: Boolean, default: false },
    updatedBy: { type: String, default: null },
  },
  opts,
)
export const Role = models.Role || model('Role', roleSchema)

const permissionSchema = new Schema(
  { key: { type: String, required: true, unique: true }, label: String, group: String, ceoOnly: Boolean },
  { versionKey: false },
)
export const Permission = models.Permission || model('Permission', permissionSchema)

const sessionSchema = new Schema(
  {
    sessionId: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['ceo', 'employee'], required: true },
    mfaVerified: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true, index: true },
    revokedAt: { type: Date, default: null },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
    lastSeenAt: { type: Date, default: () => new Date() },
    mfaFailedAttempts: { type: Number, default: 0 },
    mfaLockedUntil: { type: Date, default: null },
    tabHiddenMs: { type: Number, default: 0 },
    csrfToken: { type: String, default: '' },
  },
  opts,
)
export const Session = models.Session || model('Session', sessionSchema)

const totpSecretSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    encryptedSecret: { type: String, required: true },
    confirmedAt: { type: Date, default: null },
  },
  opts,
)
export const TotpSecret = models.TotpSecret || model('TotpSecret', totpSecretSchema)

const recoveryCodeSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    codeHash: { type: String, required: true },
    usedAt: { type: Date, default: null },
  },
  opts,
)
export const RecoveryCode = models.RecoveryCode || model('RecoveryCode', recoveryCodeSchema)

export type UserDoc = InstanceType<Model<any>> extends never ? never : any
