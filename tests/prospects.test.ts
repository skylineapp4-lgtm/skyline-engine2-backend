import fs from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootHarness } from './helpers/harness'

const suite = process.env.MONGODB_URI || fs.existsSync('.env.development.local') ? describe : describe.skip

suite('Integration: verified contact profile gates outreach', () => {
  let h: Awaited<ReturnType<typeof bootHarness>>

  beforeAll(async () => {
    h = await bootHarness()
  }, 240_000)

  afterAll(async () => {
    if (h) await h.teardown()
  }, 120_000)

  it('requires a phone, named contact and role before promotion and blocks incomplete outreach', async () => {
    const { Prospect } = await import('../server/models')
    const { setProspectContact } = await import('../server/services/prospects')
    const { startProspectOutreach } = await import('../server/services/conversations')
    const { setSetting } = await import('../server/services/settings')
    const { addSuppression } = await import('../server/services/outbound')

    await setSetting('outreachEnabled', true, 'test')
    const prospect: any = await Prospect.create({
      companyName: 'Acme Robotics GmbH',
      domain: 'acme-robotics.de',
      website: 'https://acme-robotics.de',
      dedupeKey: 'domain:acme-robotics.de',
      country: 'Germany',
      contactEmail: 'vertrieb@acme-robotics.de',
      contactEmailSource: 'https://acme-robotics.de/kontakt',
      qualificationStatus: 'qualified',
      qualificationScore: 80,
      missingFields: ['contactPhone', 'contactName', 'contactRole'],
      target: { industries: ['robotics'], geographies: ['Germany'], profile: '' },
    })

    // Email alone is not enough: outreach is refused and says what is missing.
    await expect(startProspectOutreach(String(prospect._id), { trigger: 'ceo' })).rejects.toThrow(/phone number/i)
    const unchanged: any = await Prospect.findById(prospect._id).lean()
    expect(unchanged.qualificationStatus).toBe('qualified')

    // National phone numbers are normalised using the target geographies.
    const updated: any = await setProspectContact({ id: 'ceo-1', name: 'CEO' }, String(prospect._id), {
      phone: '030 1234567',
      contactName: 'Maria Keller',
      contactRole: 'Geschäftsführerin',
      sourceNote: 'Impressum, checked by hand',
    })
    expect(updated.contactPhone).toBe('+49301234567')
    expect(updated.qualificationStatus).toBe('ready_for_conversation')
    expect(updated.missingFields).toEqual([])

    // Malformed numbers are rejected, never stored.
    await expect(
      setProspectContact({ id: 'ceo-1', name: 'CEO' }, String(prospect._id), { phone: '12345' }),
    ).rejects.toThrow(/valid phone number/i)

    // Suppressed addresses cannot be added.
    await addSuppression('blocked@acme-robotics.de', { source: 'manual', reason: 'test suppression' })
    await expect(
      setProspectContact({ id: 'ceo-1', name: 'CEO' }, String(prospect._id), { email: 'blocked@acme-robotics.de' }),
    ).rejects.toThrow(/suppression list/i)

    const after: any = await Prospect.findById(prospect._id).lean()
    expect(after.contactEmail).toBe('vertrieb@acme-robotics.de')
    expect(after.contactName).toBe('Maria Keller')
    expect(after.contactRole).toBe('Geschäftsführerin')
    expect(after.qualificationStatus).toBe('ready_for_conversation')
  })
})
