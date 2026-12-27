import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { SMTPServer } from 'smtp-server'
import { simpleParser } from 'mailparser'

export interface StubPaystackRecord {
  amount: number
  currency: string
  metadata: any
  status: string
  id: number
}

export interface StubState {
  paystack: Map<string, StubPaystackRecord>
  engine3Jobs: Map<string, { status: string; output: any; error?: string }>
  engine4Reports: Map<string, { status: string; output: any; error?: string }>
  paystackInitializeCalls: number
  aiCalls: number
  smtpMessages: { from: string; to: string; subject: string; text: string; attachments: string[] }[]
}

export function samplePdfBytes(size = 3000): Buffer {
  return Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(size, 'x'), Buffer.from('\n%%EOF')])
}

function completion(content: string) {
  return JSON.stringify({
    id: 'stub-completion',
    model: 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  })
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

export async function startStubServer(): Promise<{ url: string; state: StubState; close: () => Promise<void> }> {
  const state: StubState = {
    paystack: new Map(),
    engine3Jobs: new Map(),
    engine4Reports: new Map(),
    paystackInitializeCalls: 0,
    aiCalls: 0,
    smtpMessages: [],
  }
  let sequence = 1

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    try {
      if (url.pathname === '/health') return send(200, { status: 'ok' })
      if (url.pathname === '/models') return send(200, { data: [{ id: 'stub-model' }] })
      if (url.pathname === '/search') return send(200, { results: [] })
      if (url.pathname === '/balance') return send(200, { status: true, data: [] })

      if (url.pathname === '/chat/completions' && req.method === 'POST') {
        state.aiCalls += 1
        const body = JSON.parse((await readBody(req)) || '{}')
        const system = String(body?.messages?.[0]?.content ?? '')
        const user = String(body?.messages?.[1]?.content ?? '')
        const all = `${system}\n${user}`
        if (all.includes('Build the Engine 3 research brief')) {
          const match = all.match(/Purchased companies: (\d+)/)
          const count = match ? Number(match[1]) : 5
          return send(
            200,
            JSON.parse(
              completion(
                JSON.stringify({
                  ok: true,
                  brief: {
                    title: 'Robotics market research',
                    companyCount: count,
                    industries: ['robotics'],
                    geographies: ['United Kingdom'],
                    targetProfile: 'B2B robotics companies',
                    scopeSummary: 'Evidence-based company research',
                    exclusions: [],
                    assumptions: [],
                    reportTitle: 'UK Robotics Company Report',
                    reportAudience: 'Executive team',
                    brandName: 'Skyline AI',
                  },
                  qualityIssues: [],
                  recommendEscalation: false,
                  escalationReason: null,
                }),
              ),
            ),
          )
        }
        return send(200, JSON.parse(completion('{}')))
      }

      if (url.pathname === '/transaction/initialize' && req.method === 'POST') {
        const auth = req.headers.authorization ?? ''
        if (!auth.startsWith('Bearer sk_')) return send(401, { status: false, message: 'Invalid key' })
        state.paystackInitializeCalls += 1
        const body = JSON.parse((await readBody(req)) || '{}')
        const record: StubPaystackRecord = {
          amount: body.amount,
          currency: body.currency,
          metadata: body.metadata ?? {},
          status: 'pending',
          id: sequence++,
        }
        state.paystack.set(body.reference, record)
        return send(200, {
          status: true,
          message: 'Authorization URL created',
          data: {
            authorization_url: `https://stub.paystack.local/pay/${body.reference}`,
            access_code: `ac_${body.reference}`,
            reference: body.reference,
          },
        })
      }

      if (url.pathname.startsWith('/transaction/verify/')) {
        const reference = decodeURIComponent(url.pathname.split('/').pop() ?? '')
        const record = state.paystack.get(reference)
        if (!record) return send(400, { status: false, message: 'Transaction reference not found' })
        return send(200, {
          status: true,
          message: 'Verification successful',
          data: {
            status: record.status,
            reference,
            amount: record.amount,
            currency: record.currency,
            id: record.id,
            metadata: record.metadata,
            paid_at: new Date().toISOString(),
            channel: 'card',
            gateway_response: record.status === 'success' ? 'Successful' : record.status,
          },
        })
      }

      if (url.pathname === '/jobs' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const id = `e3-${sequence++}`
        const count = Number(body.companyCount) || 1
        const companies = Array.from({ length: count }, (_, i) => ({
          name: `Example Company ${i + 1}`,
          website: `https://company${i + 1}.example`,
          industry: (body.industries ?? ['Robotics'])[0] ?? 'Robotics',
          location: (body.geographies ?? ['United Kingdom'])[0] ?? 'United Kingdom',
          description: `A verified company profile for company ${i + 1}`,
          sources: [`https://source${i + 1}.example/profile`],
        }))
        state.engine3Jobs.set(id, { status: 'completed', output: { companies } })
        return send(200, { id })
      }
      if (url.pathname.startsWith('/jobs/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '')
        const job = state.engine3Jobs.get(id)
        if (!job) return send(404, { error: 'not found' })
        return send(200, { id, status: job.status, output: job.output ?? null, error: job.error ?? null })
      }

      if (url.pathname === '/reports' && req.method === 'POST') {
        await readBody(req)
        const id = `e4-${sequence++}`
        state.engine4Reports.set(id, {
          status: 'completed',
          output: { pdf_base64: samplePdfBytes().toString('base64'), file_name: 'Skyline-AI-Report.pdf' },
        })
        return send(200, { report_id: id })
      }
      if (url.pathname.startsWith('/reports/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '')
        const report = state.engine4Reports.get(id)
        if (!report) return send(404, { error: 'not found' })
        return send(200, { id, status: report.status, output: report.output ?? null, error: report.error ?? null })
      }

      return send(404, { error: 'unstubbed route', path: url.pathname })
    } catch (err) {
      return send(500, { error: (err as Error).message })
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

export async function startFakeSmtp(state: StubState): Promise<{ port: number; close: () => Promise<void> }> {
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    onAuth(auth, _session, callback) {
      callback(null, { user: auth.username ?? 'test' })
    },
    onData(stream, _session, callback) {
      simpleParser(stream)
        .then((parsed) => {
          const addressText = (value: unknown): string => {
            if (!value) return ''
            if (Array.isArray(value)) return value.map((v: any) => v?.text ?? '').join(', ')
            return (value as { text?: string }).text ?? ''
          }
          state.smtpMessages.push({
            from: addressText(parsed.from),
            to: addressText(parsed.to),
            subject: parsed.subject ?? '',
            text: parsed.text ?? '',
            attachments: parsed.attachments.map((a) => a.filename ?? ''),
          })
          callback()
        })
        .catch((err) => callback(err))
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.server.address() as AddressInfo).port
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}
