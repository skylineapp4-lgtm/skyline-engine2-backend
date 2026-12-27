import { Notification, User } from '../models'

export interface NotifyInput {
  type: string
  priority?: 'critical' | 'important' | 'normal'
  title: string
  body?: string
  link?: string | null
  entity?: { type: string; id: string } | null
  dedupeKey?: string | null
}

export async function notifyUser(userId: string, input: NotifyInput): Promise<any | null> {
  const dedupeKey = input.dedupeKey ? `${input.dedupeKey}:${userId}` : null
  try {
    return await Notification.create({
      recipientId: userId,
      type: input.type,
      priority: input.priority ?? 'normal',
      title: input.title,
      body: input.body ?? '',
      link: input.link ?? null,
      entity: input.entity ?? undefined,
      dedupeKey,
    })
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return null
    throw err
  }
}

export async function getCeoUsers(): Promise<any[]> {
  return User.find({ role: 'ceo', status: 'active' }).lean()
}

export async function notifyCeo(input: NotifyInput): Promise<void> {
  const ceos = await getCeoUsers()
  for (const ceo of ceos) {
    await notifyUser(String(ceo._id), input)
  }
  if ((input.priority ?? 'normal') === 'critical' && ceos.length > 0) {
    // Critical CEO alerts also go to email when the mailbox is usable; failures never block the operation.
    try {
      const { deliverOutboundEmail } = await import('./outbound')
      for (const ceo of ceos) {
        await deliverOutboundEmail({
          to: ceo.email,
          subject: `[Skyline alert] ${input.title}`,
          text: `${input.title}\n\n${input.body ?? ''}\n\nOpen the dashboard for details.`,
          purpose: 'ceo_alert',
        })
      }
    } catch (err) {
      console.error('[v0] CEO alert email skipped:', (err as Error).message)
    }
  }
}

export async function listNotifications(userId: string, limit = 50) {
  return Notification.find({ recipientId: userId }).sort({ createdAt: -1 }).limit(limit).lean()
}

export async function unreadNotificationCount(userId: string): Promise<number> {
  return Notification.countDocuments({ recipientId: userId, readAt: null })
}

export async function markNotificationRead(userId: string, id: string): Promise<void> {
  await Notification.updateOne({ _id: id, recipientId: userId }, { $set: { readAt: new Date() } })
}

export async function markAllNotificationsRead(userId: string): Promise<void> {
  await Notification.updateMany({ recipientId: userId, readAt: null }, { $set: { readAt: new Date() } })
}
