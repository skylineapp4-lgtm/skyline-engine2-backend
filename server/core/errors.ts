export class AppError extends Error {
  status: number
  code: string
  details?: unknown

  constructor(message: string, opts: { status?: number; code?: string; details?: unknown } = {}) {
    super(message)
    this.name = new.target.name
    this.status = opts.status ?? 500
    this.code = opts.code ?? 'internal_error'
    this.details = opts.details
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { status: 422, code: 'validation_error', details })
  }
}

export class AuthError extends AppError {
  constructor(message = 'Authentication required', code = 'unauthenticated') {
    super(message, { status: 401, code })
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action') {
    super(message, { status: 403, code: 'forbidden' })
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, { status: 404, code: 'not_found' })
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'conflict') {
    super(message, { status: 409, code })
  }
}

export class RateLimitError extends AppError {
  constructor(message = 'Too many requests. Please try again later.', retryAfterSeconds = 60) {
    super(message, { status: 429, code: 'rate_limited', details: { retryAfterSeconds } })
  }
}

export class ConfigError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { status: 503, code: 'not_configured', details })
  }
}

export class UpstreamError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { status: 502, code: 'upstream_error', details })
  }
}

export class ApprovalRequiredError extends AppError {
  constructor(message: string, approvalId?: string) {
    super(message, { status: 409, code: 'approval_required', details: { approvalId } })
  }
}

export class JobRetryError extends Error {
  retryable: boolean
  constructor(message: string, retryable = true) {
    super(message)
    this.name = 'JobRetryError'
    this.retryable = retryable
  }
}
