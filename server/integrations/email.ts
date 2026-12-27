import nodemailer from 'nodemailer'
import { ImapFlow } from 'imapflow'
import { getEnv } from '../config/env'
import { ConfigError, UpstreamError } from '../core/errors'
import { sanitizeHeaderValue } from '../core/communication'

export interface EmailAttachment {
  filename: string
  content: Buffer
  contentType: string
}

export function smtpConfig() {
  return {
    host: getEnv('EMAIL_HOST'),
    port: Number(getEnv('EMAIL_PORT') || 465),
    secure: getEnv('EMAIL_SECURE') !== 'false',
    user: getEnv('EMAIL_USER', getEnv('EMAIL_ADDRESS')),
    pass: getEnv('EMAIL_SMTP_PASSWORD', getEnv('EMAIL_PASSWORD')),
    address: getEnv('EMAIL_ADDRESS'),
    fromName: getEnv('EMAIL_FROM_NAME', 'Skyline AI'),
    replyTo: getEnv('EMAIL_REPLY_TO', getEnv('EMAIL_ADDRESS')),
  }
}

export function imapConfig() {
  return {
    host: getEnv('EMAIL_IMAP_HOST'),
    port: Number(getEnv('EMAIL_IMAP_PORT') || 993),
    secure: getEnv('EMAIL_IMAP_SECURE') !== 'false',
    user: getEnv('EMAIL_IMAP_USER', getEnv('EMAIL_ADDRESS')),
    pass: getEnv('EMAIL_IMAP_PASSWORD', getEnv('EMAIL_PASSWORD')),
  }
}

export function isSmtpConfigured(): boolean {
  const c = smtpConfig()
  return !!(c.host && c.port && c.address && c.pass)
}

export function isImapConfigured(): boolean {
  const c = imapConfig()
  return !!(c.host && c.port && c.user && c.pass)
}

function createTransport() {
  const c = smtpConfig()
  if (!isSmtpConfigured()) throw new ConfigError('SMTP mailbox is not configured')
  return nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  })
}

export async function smtpSend(input: {
  to: string
  subject: string
  text: string
  attachments?: EmailAttachment[]
  replyTo?: string
  inReplyTo?: string
  references?: string[]
}): Promise<{ messageId: string; accepted: string[] }> {
  const c = smtpConfig()
  const transport = createTransport()
  try {
    const info = await transport.sendMail({
      from: `"${c.fromName}" <${c.address}>`,
      to: input.to,
      replyTo: input.replyTo ?? c.replyTo,
      subject: sanitizeHeaderValue(input.subject),
      text: input.text,
      attachments: input.attachments?.map((a) => ({
        filename: sanitizeHeaderValue(a.filename),
        content: a.content,
        contentType: a.contentType,
      })),
      inReplyTo: input.inReplyTo,
      references: input.references?.length ? input.references : undefined,
    })
    return {
      messageId: info.messageId ?? '',
      accepted: Array.isArray(info.accepted) ? info.accepted.map(String) : [],
    }
  } catch (err) {
    throw new UpstreamError(`SMTP send failed: ${(err as Error).message}`)
  } finally {
    transport.close()
  }
}

export async function verifySmtp(): Promise<{ ok: boolean; message: string }> {
  if (!isSmtpConfigured()) return { ok: false, message: 'SMTP is not configured' }
  try {
    const transport = createTransport()
    await transport.verify()
    transport.close()
    return { ok: true, message: 'SMTP connection and credentials verified' }
  } catch (err) {
    return { ok: false, message: `SMTP verification failed: ${(err as Error).message}` }
  }
}

export async function verifyImap(): Promise<{ ok: boolean; message: string }> {
  if (!isImapConfigured()) return { ok: false, message: 'IMAP is not configured' }
  const c = imapConfig()
  const client = new ImapFlow({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  })
  try {
    await client.connect()
    await client.mailboxOpen('INBOX')
    await client.logout()
    return { ok: true, message: 'IMAP connection and credentials verified' }
  } catch (err) {
    try {
      await client.close()
    } catch {
      // ignore close failures
    }
    return { ok: false, message: `IMAP verification failed: ${(err as Error).message}` }
  }
}
