import { Counter } from '../models'

export async function nextSequence(name: string): Promise<number> {
  const doc = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  ).lean()
  return (doc as { seq: number }).seq
}

export async function nextOrderNumber(): Promise<string> {
  const seq = await nextSequence('order')
  return `SKY-${String(1000 + seq).padStart(5, '0')}`
}

export async function nextCaseNumber(): Promise<string> {
  const seq = await nextSequence('support_case')
  return `CS-${String(1000 + seq).padStart(5, '0')}`
}

export async function nextEmployeeCode(): Promise<string> {
  const seq = await nextSequence('employee')
  return `EMP-${String(seq).padStart(3, '0')}`
}
