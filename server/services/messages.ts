import { DirectMessage, MessageThread, User } from '../models'
import { ForbiddenError, NotFoundError, ValidationError } from '../core/errors'
import { can } from '../core/permissions'
import { audit } from './audit'
import { notifyUser } from './notifications'
import type { AuthContext } from './auth'

function canViewAll(ctx: AuthContext): boolean {
  return can(ctx.permissions, 'messages.read_all')
}

export async function listThreadsForUser(ctx: AuthContext) {
  const filter = canViewAll(ctx) ? {} : { participantIds: ctx.userId }
  const threads = await MessageThread.find(filter).sort({ lastMessageAt: -1, createdAt: -1 }).limit(100).lean()
  const ids = (threads as any[]).map((t) => t.participantIds).flat().map(String)
  const users = await User.find({ _id: { $in: Array.from(new Set(ids)) } }).lean()
  const names = new Map((users as any[]).map((u) => [String(u._id), u.name]))
  const lastMessages = await Promise.all(
    (threads as any[]).map((t) => DirectMessage.findOne({ threadId: t._id }).sort({ createdAt: -1 }).lean()),
  )
  const unread = await Promise.all(
    (threads as any[]).map((t) =>
      DirectMessage.countDocuments({
        threadId: t._id,
        senderId: { $ne: ctx.userId },
        'readBy.userId': { $ne: ctx.userId },
      }),
    ),
  )
  return (threads as any[]).map((t, i) => ({
    id: String(t._id),
    kind: t.kind,
    title: t.kind === 'group' ? t.title : (t.participantIds.map(String).find((p: string) => p !== ctx.userId) && names.get(t.participantIds.map(String).find((p: string) => p !== ctx.userId))) || 'Direct message',
    participants: t.participantIds.map((p: any) => ({ id: String(p), name: names.get(String(p)) ?? 'Unknown' })),
    lastMessagePreview: lastMessages[i]?.body?.slice(0, 120) ?? '',
    lastMessageAt: t.lastMessageAt ?? t.createdAt,
    unreadCount: unread[i],
  }))
}

export async function getThreadForUser(ctx: AuthContext, threadId: string) {
  const thread = await MessageThread.findById(threadId).lean() as any
  if (!thread) throw new NotFoundError('Conversation not found')
  const isParticipant = thread.participantIds.map(String).includes(ctx.userId)
  if (!isParticipant && !canViewAll(ctx)) throw new ForbiddenError()
  const messages = await DirectMessage.find({ threadId }).sort({ createdAt: 1 }).limit(500).lean()
  const users = await User.find({ _id: { $in: thread.participantIds } }).lean()
  const names = new Map((users as any[]).map((u) => [String(u._id), u.name]))
  return {
    id: String(thread._id),
    kind: thread.kind,
    title: thread.kind === 'group' ? thread.title : names.get(thread.participantIds.map(String).find((p: string) => p !== ctx.userId)) ?? 'Direct message',
    participants: thread.participantIds.map((p: any) => ({ id: String(p), name: names.get(String(p)) ?? 'Unknown' })),
    messages: (messages as any[]).map((m) => ({
      id: String(m._id),
      senderId: String(m.senderId),
      senderName: m.senderName,
      senderRole: m.senderRole,
      body: m.body,
      createdAt: m.createdAt,
      readBy: (m.readBy ?? []).map((r: any) => String(r.userId)),
    })),
  }
}

export async function createDirectThread(ctx: AuthContext, otherUserId: string) {
  if (!otherUserId || otherUserId === ctx.userId) throw new ValidationError('Choose another person to message')
  const other = await User.findById(otherUserId).lean() as any
  if (!other || other.status !== 'active') throw new NotFoundError('Person not found')
  if (other.role === 'ceo' && ctx.kind !== 'ceo') {
    throw new ForbiddenError('Only the CEO can start a conversation with the CEO account')
  }
  if (ctx.kind !== 'ceo' && !can(ctx.permissions, 'messages.send_ceo')) {
    throw new ForbiddenError('Starting new conversations is restricted to the CEO')
  }
  const directKey = `dm:${[ctx.userId, otherUserId].sort().join(':')}`
  const existing = await MessageThread.findOne({ directKey }).lean() as any
  if (existing) return { id: String(existing._id) }
  const thread = await MessageThread.create({
    kind: 'direct',
    directKey,
    participantIds: [ctx.userId, otherUserId],
    createdBy: ctx.userId,
    lastMessageAt: new Date(),
  })
  return { id: String(thread._id) }
}

export async function createGroupThread(ctx: AuthContext, input: { title: string; participantIds: string[] }) {
  if (!can(ctx.permissions, 'messages.send_ceo')) throw new ForbiddenError('Only the CEO can create group messages')
  const title = (input.title ?? '').trim()
  if (title.length < 2) throw new ValidationError('Group title is required')
  const ids = Array.from(new Set((input.participantIds ?? []).filter((id) => id && id !== ctx.userId)))
  if (ids.length < 1) throw new ValidationError('Choose at least one employee')
  const users = await User.find({ _id: { $in: ids }, status: 'active' }).lean()
  if ((users as any[]).length !== ids.length) throw new ValidationError('One or more participants are not active users')
  const thread = await MessageThread.create({
    kind: 'group',
    title,
    participantIds: [ctx.userId, ...ids],
    createdBy: ctx.userId,
    lastMessageAt: new Date(),
    directKey: null,
  })
  await audit({
    actorType: 'user',
    actorId: ctx.userId,
    actorName: ctx.user.name,
    action: 'messages.group.created',
    entityType: 'thread',
    entityId: String(thread._id),
    summary: `Created group "${title}" with ${ids.length} employee(s)`,
  })
  return { id: String(thread._id) }
}

export async function sendThreadMessage(ctx: AuthContext, threadId: string, body: string) {
  const text = (body ?? '').trim()
  if (!text) throw new ValidationError('Message cannot be empty')
  if (text.length > 4000) throw new ValidationError('Message is too long')
  const thread = await MessageThread.findById(threadId)
  if (!thread) throw new NotFoundError('Conversation not found')
  const participants = thread.participantIds.map(String)
  if (!participants.includes(ctx.userId) && !canViewAll(ctx)) throw new ForbiddenError()
  const message = await DirectMessage.create({
    threadId: thread._id,
    senderId: ctx.userId,
    senderName: ctx.user.name,
    senderRole: ctx.kind === 'ceo' ? 'CEO' : 'Employee',
    body: text,
    readBy: [{ userId: ctx.userId, at: new Date() }],
  })
  thread.lastMessageAt = new Date()
  await thread.save()
  for (const participantId of participants) {
    if (participantId === ctx.userId) continue
    await notifyUser(participantId, {
      type: 'direct_message',
      priority: 'normal',
      title: `${ctx.user.name}: ${thread.kind === 'group' ? thread.title : 'New message'}`,
      body: text.slice(0, 160),
      link: `/employee/messages?thread=${thread._id}`,
      entity: { type: 'thread', id: String(thread._id) },
    })
  }
  return {
    id: String(message._id),
    senderId: ctx.userId,
    senderName: ctx.user.name,
    senderRole: ctx.kind === 'ceo' ? 'CEO' : 'Employee',
    body: text,
    createdAt: message.createdAt,
  }
}

export async function markThreadRead(ctx: AuthContext, threadId: string) {
  const thread = await MessageThread.findById(threadId).lean() as any
  if (!thread) throw new NotFoundError('Conversation not found')
  if (!thread.participantIds.map(String).includes(ctx.userId) && !canViewAll(ctx)) throw new ForbiddenError()
  await DirectMessage.updateMany(
    { threadId, senderId: { $ne: ctx.userId }, 'readBy.userId': { $ne: ctx.userId } },
    { $push: { readBy: { userId: ctx.userId, at: new Date() } } },
  )
}
