import { describe, expect, it } from 'vitest'
import {
  contactReadiness,
  emailBelongsToCompany,
  extractEmailsFromText,
  extractObfuscatedEmails,
  extractPhoneCandidates,
  isValidE164,
  normalizeEmail,
  normalizePhone,
  pickPrimaryContact,
  registrableDomain,
  requirementLabels,
  selectContactPages,
  textContains,
  type ContactRecord,
} from '../server/core/contacts'
import { parsePageDocument } from '../server/integrations/webpage'
import {
  collectDeterministicChannels,
  contactsFromJsonLd,
  mergeContacts,
  validateExtractedContacts,
} from '../server/services/prospect-contacts'

const HOME_HTML = `<!doctype html><html><head><title>Kontakt — Acme Robotics</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme Robotics","email":"info@acme-robotics.de","telephone":"+49 30 1234567","founder":{"@type":"Person","name":"Maria Keller","jobTitle":"Geschäftsführerin"}}</script>
</head><body>
<h1>Kontakt</h1><p>Acme Robotics GmbH · Musterstraße 1, Berlin</p>
<p>Telefon: +49 30 1234567 · Fax: +49 30 7654321</p>
<p>Mobil / WhatsApp: +49 170 7654321</p>
<p>E-Mail: <a href="mailto:vertrieb@acme-robotics.de">vertrieb@acme-robotics.de</a></p>
<p>Weitere Informationen: <a href="/impressum">Impressum</a> · <a href="https://www.linkedin.com/company/acme">LinkedIn</a></p>
<a href="https://wa.me/491709876543">Chat</a>
</body></html>`

const CONTACT_HTML = `<html><head><title>Impressum</title></head><body>
<p>Acme Robotics GmbH, Musterstraße 1, 10115 Berlin</p>
<p>Vertreten durch: Maria Keller, Geschäftsführerin</p>
<p>Telefon: +49 30 1234567</p>
<p>E-Mail: info@acme-robotics.de</p>
<p>E-Mail alternativ: vertrieb [at] acme-robotics [dot] de</p>
</body></html>`

describe('contact discovery: domains and page selection', () => {
  it('resolves registrable domains including two-part suffixes', () => {
    expect(registrableDomain('www.acme-robotics.de')).toBe('acme-robotics.de')
    expect(registrableDomain('sales.acme.co.uk')).toBe('acme.co.uk')
    expect(registrableDomain('careers.sub.acme.co.uk')).toBe('acme.co.uk')
  })

  it('selects contact-capable pages on the same site only', () => {
    const links = [
      'https://www.acme-robotics.de/',
      '/kontakt.html',
      '/impressum',
      '/ueber-uns/team',
      '/blog/neuigkeiten',
      '/datenschutz',
      '/downloads/katalog.pdf?contact=1',
      'https://www.linkedin.com/company/acme',
      'https://other-site.com/contact',
      'mailto:info@acme-robotics.de',
      '/contact-us.html#form',
    ]
    expect(selectContactPages('https://www.acme-robotics.de/', links, 4)).toEqual([
      'https://www.acme-robotics.de/kontakt.html',
      'https://www.acme-robotics.de/contact-us.html',
      'https://www.acme-robotics.de/impressum',
      'https://www.acme-robotics.de/ueber-uns/team',
    ])
  })
})

describe('contact discovery: emails', () => {
  it('normalises and validates addresses without inventing characters', () => {
    expect(normalizeEmail(' Info@Acme-Robotics.DE ')).toBe('info@acme-robotics.de')
    expect(normalizeEmail('mailto:sales@acme-robotics.de?subject=Hi')).toBe('sales@acme-robotics.de')
    expect(normalizeEmail('not-an-email')).toBeNull()
    expect(normalizeEmail('logo@2x.png')).toBeNull()
    expect(normalizeEmail('test@example.com')).toBeNull()
    expect(normalizeEmail('a..b@acme.de')).toBeNull()
  })

  it('extracts plain and disguised addresses verbatim', () => {
    expect(extractEmailsFromText('Write to kontakt@acme.de or info@acme.de.')).toEqual(['kontakt@acme.de', 'info@acme.de'])
    expect(extractObfuscatedEmails('E-Mail: vertrieb [at] acme [dot] de')).toEqual([
      { email: 'vertrieb@acme.de', raw: 'vertrieb [at] acme [dot] de' },
    ])
  })

  it('accepts company-domain and free-mail addresses but not third-party ones', () => {
    expect(emailBelongsToCompany('info@acme.de', 'acme.de')).toBe('organization_domain')
    expect(emailBelongsToCompany('info@sales.acme.de', 'acme.de')).toBe('organization_domain')
    expect(emailBelongsToCompany('acme.owner@gmail.com', 'acme.de')).toBe('freemail')
    expect(emailBelongsToCompany('webmaster@agency.com', 'acme.de')).toBeNull()
  })
})

describe('contact discovery: phones', () => {
  it('normalises international and national formats to E.164', () => {
    expect(isValidE164(normalizePhone('+49 30 1234567').e164)).toBe(true)
    expect(normalizePhone('0049 30 1234567').e164).toBe('+49301234567')
    expect(normalizePhone('+49 (0)30 1234567').e164).toBe('+49301234567')
    expect(normalizePhone('030 1234567', ['Germany'])).toMatchObject({ e164: '+49301234567', country: 'Germany', valid: true })
    expect(normalizePhone('020 7946 0958', ['United Kingdom']).e164).toBe('+442079460958')
    expect(normalizePhone('(415) 555-0132', ['United States']).e164).toBe('+14155550132')
    expect(normalizePhone('080 1234 5678', ['Nigeria']).e164).toBe('+2348012345678')
  })

  it('rejects national numbers without a known country and malformed numbers', () => {
    expect(normalizePhone('030 1234567').valid).toBe(false)
    expect(normalizePhone('12345').valid).toBe(false)
    expect(normalizePhone('+49 30 123').valid).toBe(false)
    expect(normalizePhone('')).toMatchObject({ e164: null, valid: false })
  })

  it('extracts numbers from text, ignores fax numbers and marks WhatsApp/mobile hints', () => {
    const text = 'Tel.: +49 30 1234567 · Fax: +49 30 7654321 · Mobil: 0170 1234567 · WhatsApp: +49 170 7654321'
    const matches = extractPhoneCandidates(text)
    const raws = matches.map((m) => m.raw)
    expect(raws).toContain('+49 30 1234567')
    expect(raws).not.toContain('+49 30 7654321')
    expect(matches.find((m) => m.raw === '+49 30 1234567')).toMatchObject({ kindHint: 'landline', whatsapp: false })
    expect(matches.find((m) => m.raw === '0170 1234567')).toMatchObject({ kindHint: 'mobile', whatsapp: false })
    expect(matches.find((m) => m.raw === '+49 170 7654321')).toMatchObject({ kindHint: 'mobile', whatsapp: true })
  })
})

describe('contact discovery: page parsing and grounding', () => {
  const home = parsePageDocument('https://acme-robotics.de/kontakt', HOME_HTML)

  it('parses mailto, tel, WhatsApp links, visible text and JSON-LD', () => {
    expect(home.emails.map((e) => e.value)).toContain('vertrieb@acme-robotics.de')
    expect(home.emails.map((e) => e.value)).toContain('info@acme-robotics.de')
    expect(home.phones.some((p) => p.raw === '+49 30 1234567')).toBe(true)
    expect(home.phones.some((p) => p.raw === '+49 30 7654321')).toBe(false)
    expect(home.phones.some((p) => p.whatsapp && p.raw.replace(/\D/g, '').includes('1707654321'))).toBe(true)
    expect(home.phones.some((p) => p.whatsapp && p.raw.replace(/\D/g, '').includes('1709876543'))).toBe(true)
    expect(home.jsonLd).toContainEqual({
      kind: 'person',
      name: 'Maria Keller',
      role: 'Geschäftsführerin',
      email: null,
      phone: null,
    })
    expect(home.jsonLd).toContainEqual({
      kind: 'organization',
      name: 'Acme Robotics',
      role: null,
      email: 'info@acme-robotics.de',
      phone: '+49 30 1234567',
    })
    expect(home.links).toContain('https://acme-robotics.de/impressum')
  })

  it('grounds text verbatim (modulo punctuation) and by digits for phones', () => {
    expect(textContains('Vertreten durch: Maria Keller, Geschäftsführerin', 'Maria Keller', { minLen: 3 })).toBe(true)
    expect(textContains('Telefon: 030/1234567', '030 1234567', { allowDigits: true })).toBe(true)
    expect(textContains('Nichts dergleichen', 'Maria Keller', { minLen: 3 })).toBe(false)
  })

  it('collects verified channels and drops disguised-only or external addresses', () => {
    const contact = parsePageDocument('https://acme-robotics.de/impressum', CONTACT_HTML)
    const channels = collectDeterministicChannels([home, contact], {
      companyDomain: 'acme-robotics.de',
      countryHints: ['Germany'],
    })
    expect(channels.emails.map((e) => e.value)).toEqual(['vertrieb@acme-robotics.de', 'info@acme-robotics.de'])
    expect(channels.emails.every((e) => e.kind === 'organization_domain')).toBe(true)
    expect(channels.phones.some((p) => p.e164 === '+49301234567' && p.type === 'landline')).toBe(true)
    expect(channels.phones.find((p) => p.whatsapp)?.e164).toBe('+491707654321')
  })

  it('keeps only model contacts whose evidence is verbatim on the company website', () => {
    const contact = parsePageDocument('https://acme-robotics.de/impressum', CONTACT_HTML)
    const pages = [home, contact]
    const channels = collectDeterministicChannels(pages, { companyDomain: 'acme-robotics.de', countryHints: ['Germany'] })
    const context = { companyName: 'Acme Robotics', companyDomain: 'acme-robotics.de', countryHints: ['Germany'] }

    const validated = validateExtractedContacts(
      {
        contacts: [
          {
            name: 'Maria Keller',
            role: 'Geschäftsführerin',
            email: 'maria@acme-robotics.de',
            phone: '+49 30 1234567',
            whatsapp: '+49 170 7654321',
            sourceUrl: 'ignored',
            evidence: 'Vertreten durch: Maria Keller, Geschäftsführerin',
          },
          {
            name: 'Invented Person',
            role: 'CEO',
            email: 'ceo@acme-robotics.de',
            phone: null,
            whatsapp: null,
            sourceUrl: 'https://acme-robotics.de/impressum',
            evidence: 'Invented Person is the CEO',
          },
          {
            name: 'Maria Keller',
            role: 'Geschäftsführerin',
            email: null,
            phone: null,
            whatsapp: null,
            sourceUrl: 'https://acme-robotics.de/impressum',
            evidence: 'Acme Robotics GmbH, Musterstraße 1, 10115 Berlin',
          },
        ],
        generalEmail: 'info@acme-robotics.de',
        generalPhone: '+49 30 1234567',
        whatsapp: '+49 170 7654321',
        notes: '',
      },
      pages,
      channels,
      context,
    )

    // The invented email is not on the website, so it is dropped from Maria Keller.
    expect(validated.contacts).toHaveLength(1)
    expect(validated.contacts[0]).toMatchObject({
      name: 'Maria Keller',
      role: 'Geschäftsführerin',
      email: null,
      phone: '+49301234567',
      whatsapp: '+491707654321',
      sourceUrl: 'https://acme-robotics.de/impressum',
    })
    expect(validated.generalEmails).toEqual(['info@acme-robotics.de'])
    expect(validated.generalPhones).toEqual(['+49301234567'])
    expect(validated.whatsapps).toEqual(['+491707654321'])

    const fromJsonLd = contactsFromJsonLd(pages, channels, context)
    expect(fromJsonLd[0]).toMatchObject({ name: 'Maria Keller', role: 'Geschäftsführerin', evidence: 'Maria Keller' })
    expect(mergeContacts([...validated.contacts, ...fromJsonLd])).toHaveLength(1)
  })

  it('never accepts a WhatsApp number the website does not list as WhatsApp', () => {
    const pages = [home]
    const channels = collectDeterministicChannels(pages, { companyDomain: 'acme-robotics.de', countryHints: ['Germany'] })
    const validated = validateExtractedContacts(
      {
        contacts: [],
        generalEmail: null,
        generalPhone: '+49 30 1234567',
        whatsapp: '+49 30 1234567',
        notes: '',
      },
      pages,
      channels,
      { companyName: 'Acme Robotics', companyDomain: 'acme-robotics.de', countryHints: ['Germany'] },
    )
    expect(validated.whatsapps).toEqual([])
  })
})

describe('contact readiness and primary contact', () => {
  it('requires verified email, phone, named contact and role', () => {
    expect(
      contactReadiness({
        contactEmail: 'info@acme-robotics.de',
        contactPhone: '+49301234567',
        contactName: 'Maria Keller',
        contactRole: 'Geschäftsführerin',
      }),
    ).toEqual({ ready: true, missing: [] })
    expect(contactReadiness({ contactEmail: '', contactPhone: '030 1234567', contactName: ' ', contactRole: null })).toEqual({
      ready: false,
      missing: ['contactEmail', 'contactPhone', 'contactName', 'contactRole'],
    })
    expect(requirementLabels(['contactPhone', 'contactRole'])).toBe('phone number, role of the contact person')
  })

  it('prefers a senior named contact with reachable channels', () => {
    const contacts: ContactRecord[] = [
      { name: 'Tom Smith', role: 'Sales Manager', email: null, phone: '+441234567890', whatsapp: null, sourceUrl: null, evidence: null },
      { name: 'Maria Keller', role: 'Geschäftsführerin', email: 'maria@acme.de', phone: null, whatsapp: null, sourceUrl: null, evidence: null },
      { name: 'Sales Team', role: null, email: null, phone: null, whatsapp: null, sourceUrl: null, evidence: null },
    ]
    expect(pickPrimaryContact(contacts)?.name).toBe('Maria Keller')
    expect(pickPrimaryContact([{ name: 'Maria Keller', role: null, email: null, phone: null, whatsapp: null, sourceUrl: null, evidence: null }])?.name).toBe('Maria Keller')
    expect(pickPrimaryContact([])).toBeNull()
  })
})
