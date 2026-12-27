import { randomUUID } from 'node:crypto'
import { EventRecord } from '../models'
import { enqueue } from './jobs'

export interface SkylineEvent {
  type: string
  entityType?: string | null
  entityId?: string | null
  payload?: Record<string, any>
  idempotencyKey?: string
}

export type EventDispatcher = (event: {
  type: string
  entityType: string | null
  entityId: string | null
  payload: Record<string, any>
  idempotencyKey: string
}) => Promise<void>

let dispatcher: EventDispatcher | null = null

export function setEventDispatcher(fn: EventDispatcher): void {
  dispatcher = fn
}

export function getEventDispatcher(): EventDispatcher {
  if (!dispatcher) throw new Error('Event dispatcher not registered')
  return dispatcher
}

/**
 * Records an event (deduplicated by idempotency key) and queues durable dispatch.
 * Events are processed at-least-once; dispatchers must be idempotent.
 */
export async function emitEvent(event: SkylineEvent): Promise<any> {
  const idempotencyKey = event.idempotencyKey ?? `${event.type}:${event.entityId ?? 'x'}:${randomUUID()}`
  let record: any
  try {
    record = await EventRecord.create({
      type: event.type,
      idempotencyKey,
      entityType: event.entityType ?? null,
      entityId: event.entityId ? String(event.entityId) : null,
      payload: event.payload ?? {},
      status: 'pending',
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      record = await EventRecord.findOne({ idempotencyKey })
      if (record && record.status === 'dispatched') return record
      if (!record) return null
      await enqueue('event.dispatch', {
        idempotencyKey: `evt:${idempotencyKey}:r${Date.now()}`,
        payload: { idempotencyKey },
      })
      return record
    }
    throw err
  }
  await enqueue('event.dispatch', {
    idempotencyKey: `evt:${idempotencyKey}`,
    payload: { idempotencyKey },
  })
  return record
}

export async function dispatchEventRecord(idempotencyKey: string): Promise<void> {
  const record = await EventRecord.findOne({ idempotencyKey })
  if (!record) return
  if (record.status === 'dispatched') return
  const dispatch = getEventDispatcher()
  try {
    await dispatch({
      type: record.type,
      entityType: record.entityType,
      entityId: record.entityId,
      payload: record.payload ?? {},
      idempotencyKey,
    })
    await EventRecord.updateOne(
      { _id: record._id },
      { $set: { status: 'dispatched', dispatchedAt: new Date(), error: null } },
    )
  } catch (err) {
    await EventRecord.updateOne(
      { _id: record._id },
      { $set: { status: 'failed', error: (err as Error).message.slice(0, 1000) } },
    )
    throw err
  }
}
