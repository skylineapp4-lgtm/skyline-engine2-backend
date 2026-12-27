import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { SystemSetting } from '../models'
import { getEnv } from '../config/env'
import { stripHtml } from '../core/communication'
import { imapConfig, isImapConfigured } from '../integrations/email'
import { ingestInboundEmail } from './conversations'

const CURSOR_KEY = 'inboxLastUid'

async function getCursor(): Promise<number> {
  const doc = await SystemSetting.findOne({ key: CURSOR_KEY }).lean() as any
  return typeof doc?.value === 'number' ? doc.value : 0
}

async function setCursor(uid: number): Promise<void> {
  await SystemSetting.updateOne({ key: CURSOR_KEY }, { $set: { value: uid, description: 'IMAP UID cursor for inbox polling' } }, { upsert: true })
}

/**
 * Fetches new messages from the Skyline mailbox and feeds them to the
 * conversation pipeline. Returns skipped when IMAP is not configured.
 */
export async function pollInbox(): Promise<{ status: string; processed: number; accepted: number; errors: number }> {
  if (!isImapConfigured()) return { status: 'not_configured', processed: 0, accepted: 0, errors: 0 }
  const c = imapConfig()
  const client = new ImapFlow({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
    socketTimeout: 30_000,
  })
  let processed = 0
  let accepted = 0
  let errors = 0
  try {
    await client.connect()
    const mailbox = await client.mailboxOpen('INBOX')
    const lastUid = await getCursor()
    const uidNext = mailbox.uidNext || 1
    let start: number
    if (lastUid > 0) {
      start = lastUid + 1
    } else {
      // First run: process only the most recent messages to avoid ingesting years of history.
      start = Math.max(1, uidNext - 25)
    }
    if (start >= uidNext) {
      await client.logout()
      return { status: 'no_new_mail', processed: 0, accepted: 0, errors: 0 }
    }
    let maxUid = lastUid
    for await (const msg of client.fetch(`${start}:*`, { uid: true, source: true }, { uid: true })) {
      processed += 1
      const uid = Number(msg.uid)
      if (uid > maxUid) maxUid = uid
      try {
        if (!msg.source) continue
        const parsed = await simpleParser(msg.source)
        const from = parsed.from?.value?.[0]
        if (!from?.address) continue
        const references = Array.isArray(parsed.references)
          ? parsed.references
          : typeof parsed.references === 'string'
            ? parsed.references.split(/\s+/).filter(Boolean)
            : []
        const text = parsed.text?.trim() || (typeof parsed.html === 'string' ? stripHtml(parsed.html) : '')
        const result = await ingestInboundEmail({
          fromEmail: from.address,
          fromName: from.name ?? null,
          to: Array.isArray(parsed.to) ? parsed.to.flatMap((t) => (t.value ?? []).map((v) => v.address ?? '')).filter(Boolean) : [],
          subject: parsed.subject ?? '',
          text: text.slice(0, 30_000),
          messageId: parsed.messageId ?? null,
          inReplyTo: typeof parsed.inReplyTo === 'string' ? parsed.inReplyTo : null,
          references,
          receivedAt: parsed.date ? new Date(parsed.date) : new Date(),
          imapUid: String(uid),
        })
        if (['accepted', 'duplicate'].includes(result.status)) accepted += 1
      } catch (err) {
        errors += 1
        console.error('[v0] inbox message failed:', (err as Error).message)
      }
    }
    if (maxUid > lastUid) await setCursor(maxUid)
    await client.logout()
    return { status: errors > 0 ? 'partial' : 'ok', processed, accepted, errors }
  } catch (err) {
    try {
      await client.close()
    } catch {
      // ignore close failures
    }
    throw err
  }
}

export { getEnv }
