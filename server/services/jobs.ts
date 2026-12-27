import { randomUUID } from 'node:crypto'
import { JobRecord } from '../models'
import { JobRetryError } from '../core/errors'

export type JobHandler = (
  payload: Record<string, any>,
  ctx: { jobId: string; attempts: number },
) => Promise<{ result?: unknown; skipped?: boolean } | void>

const registry = new Map<string, JobHandler>()
const deadListeners: ((job: any, err: Error) => Promise<void> | void)[] = []

export const JOB_LEASE_MS = 5 * 60 * 1000
export const DEFAULT_MAX_ATTEMPTS = 5

export function registerJobHandler(type: string, handler: JobHandler): void {
  registry.set(type, handler)
}

export function getRegisteredJobTypes(): string[] {
  return Array.from(registry.keys())
}

export function onJobDead(listener: (job: any, err: Error) => Promise<void> | void): void {
  deadListeners.push(listener)
}

function isDuplicateKeyError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: number }).code === 11000
}

export interface EnqueueOptions {
  idempotencyKey?: string
  runAt?: Date
  maxAttempts?: number
  payload?: Record<string, any>
}

export async function enqueue(type: string, opts: EnqueueOptions = {}): Promise<any> {
  const idempotencyKey = opts.idempotencyKey ?? `${type}:${randomUUID()}`
  try {
    return await JobRecord.create({
      type,
      idempotencyKey,
      payload: opts.payload ?? {},
      runAt: opts.runAt ?? new Date(),
      maxAttempts: opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      status: 'queued',
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const existing = await JobRecord.findOne({ idempotencyKey })
      if (existing) return existing
    }
    throw err
  }
}

export async function enqueueUnique(type: string, idempotencyKey: string, payload: Record<string, any> = {}, opts: Omit<EnqueueOptions, 'idempotencyKey' | 'payload'> = {}): Promise<any> {
  return enqueue(type, { ...opts, idempotencyKey, payload })
}

/** Re-queues a job regardless of previous state (used by CEO retry controls). */
export async function retryJobById(jobId: string): Promise<any | null> {
  return JobRecord.findOneAndUpdate(
    { _id: jobId },
    { $set: { status: 'queued', attempts: 0, runAt: new Date(), lockedAt: null, lockedBy: null, lastError: null, finishedAt: null } },
    { returnDocument: 'after' },
  )
}

/** Resets a dead/failed job matching an idempotency key so the workflow can continue. */
export async function reviveJobByIdempotencyKey(idempotencyKey: string): Promise<any | null> {
  const doc = await JobRecord.findOne({ idempotencyKey })
  if (!doc) return null
  if (doc.status === 'queued' || doc.status === 'running') return doc
  if (doc.status === 'succeeded') return doc
  doc.status = 'queued'
  doc.attempts = 0
  doc.runAt = new Date()
  doc.lockedAt = null
  doc.lockedBy = null
  doc.lastError = null
  doc.finishedAt = null
  await doc.save()
  return doc
}

export async function claimNextJob(workerId: string): Promise<any | null> {
  const now = new Date()
  const staleLock = new Date(now.getTime() - JOB_LEASE_MS)
  return JobRecord.findOneAndUpdate(
    {
      $or: [
        { status: 'queued', runAt: { $lte: now } },
        { status: 'failed', runAt: { $lte: now } },
        { status: 'running', lockedAt: { $lt: staleLock } },
      ],
    },
    { $set: { status: 'running', lockedAt: now, lockedBy: workerId }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, returnDocument: 'after' },
  )
}

function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 600_000)
}

export async function runClaimedJob(job: any, workerId: string): Promise<'processed' | 'failed'> {
  const handler = registry.get(job.type)
  try {
    if (!handler) throw new JobRetryError(`No job handler registered for type "${job.type}"`, false)
    const outcome = await handler(job.payload ?? {}, { jobId: String(job._id), attempts: job.attempts ?? 1 })
    await JobRecord.updateOne(
      { _id: job._id, lockedBy: workerId },
      {
        $set: {
          status: 'succeeded',
          result: outcome?.result ?? (outcome?.skipped ? { skipped: true } : null),
          finishedAt: new Date(),
          lastError: null,
          lockedAt: null,
          lockedBy: null,
        },
      },
    )
    return 'processed'
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err))
    const retryable = !(err instanceof JobRetryError) || err.retryable
    const attempts = job.attempts ?? 1
    const maxAttempts = job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    if (retryable && attempts < maxAttempts) {
      await JobRecord.updateOne(
        { _id: job._id },
        {
          $set: {
            status: 'failed',
            runAt: new Date(Date.now() + backoffMs(attempts)),
            lastError: error.message.slice(0, 1000),
            lockedAt: null,
            lockedBy: null,
          },
        },
      )
    } else {
      await JobRecord.updateOne(
        { _id: job._id },
        {
          $set: {
            status: 'dead',
            lastError: error.message.slice(0, 1000),
            finishedAt: new Date(),
            lockedAt: null,
            lockedBy: null,
          },
        },
      )
      for (const listener of deadListeners) {
        try {
          await listener(job, error)
        } catch (listenerErr) {
          console.error('[v0] job dead listener failed:', (listenerErr as Error).message)
        }
      }
    }
    return 'failed'
  }
}

export async function runNextJob(workerId: string): Promise<'processed' | 'idle'> {
  const job = await claimNextJob(workerId)
  if (!job) return 'idle'
  await runClaimedJob(job, workerId)
  return 'processed'
}

export async function getQueueStats() {
  const rows = await JobRecord.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])
  const stats: Record<string, number> = {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    dead: 0,
    cancelled: 0,
  }
  for (const row of rows) stats[row._id as string] = row.count as number
  return stats
}
