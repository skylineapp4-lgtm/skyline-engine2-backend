export interface ResearchCompany {
  name: string
  website?: string | null
  industry?: string | null
  location?: string | null
  description?: string | null
  sources?: string[]
}

export interface ResearchQualityResult {
  passed: boolean
  checks: { id: string; passed: boolean; detail: string }[]
  issues: string[]
  companyCount: number
  duplicateCount: number
}

function norm(s: string | undefined | null): string {
  return (s ?? '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '').trim()
}

export function evaluateResearchOutput(
  output: { companies?: ResearchCompany[] } | null | undefined,
  requirements: { companyCount: number },
): ResearchQualityResult {
  const companies = Array.isArray(output?.companies) ? output!.companies! : []
  const checks: ResearchQualityResult['checks'] = []
  const issues: string[] = []

  const expected = Math.max(1, requirements.companyCount || 1)
  const countOk = companies.length === expected
  checks.push({
    id: 'company_count',
    passed: countOk,
    detail: countOk ? `${companies.length} companies as requested` : `Requested ${expected}, received ${companies.length}`,
  })
  if (!countOk) issues.push('company_count_mismatch')

  const keys = companies.map((c) => norm(c.website) || norm(c.name))
  const unique = new Set(keys.filter(Boolean))
  const duplicates = keys.length - unique.size
  const dupOk = duplicates === 0
  checks.push({ id: 'no_duplicates', passed: dupOk, detail: dupOk ? 'No duplicate companies' : `${duplicates} duplicate companies found` })
  if (!dupOk) issues.push('duplicate_companies')

  const missingName = companies.filter((c) => !c.name || !String(c.name).trim()).length
  const nameOk = missingName === 0
  checks.push({ id: 'required_fields', passed: nameOk, detail: nameOk ? 'All companies have required fields' : `${missingName} companies missing required name` })
  if (!nameOk) issues.push('missing_required_fields')

  const sourced = companies.filter((c) => Array.isArray(c.sources) && c.sources.length > 0).length
  const sourceOk = companies.length > 0 && sourced === companies.length
  checks.push({
    id: 'evidence_sources',
    passed: sourceOk,
    detail: sourceOk ? 'Every company has at least one source URL' : `${companies.length - sourced} companies lack source URLs`,
  })
  if (!sourceOk) issues.push('missing_sources')

  return { passed: issues.length === 0, checks, issues, companyCount: companies.length, duplicateCount: duplicates }
}

export interface ReportArtifactQuality {
  passed: boolean
  checks: { id: string; passed: boolean; detail: string }[]
  issues: string[]
}

export function isPdfBuffer(bytes: Uint8Array): boolean {
  return bytes.length > 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
}

export function evaluateReportArtifact(input: {
  bytes?: Uint8Array | null
  url?: string | null
  sizeBytes?: number | null
  sample?: boolean
}): ReportArtifactQuality {
  const checks: ReportArtifactQuality['checks'] = []
  const issues: string[] = []

  const hasRef = !!(input.bytes?.length || input.url)
  checks.push({ id: 'artifact_present', passed: hasRef, detail: hasRef ? 'Artifact reference present' : 'No artifact returned' })
  if (!hasRef) issues.push('missing_artifact')

  if (input.bytes?.length) {
    const pdfOk = isPdfBuffer(input.bytes)
    checks.push({ id: 'pdf_signature', passed: pdfOk, detail: pdfOk ? 'Valid PDF signature' : 'Artifact is not a PDF' })
    if (!pdfOk) issues.push('invalid_pdf')
    const sizeOk = input.bytes.length > 1000 && input.bytes.length < 25 * 1024 * 1024
    checks.push({ id: 'pdf_size', passed: sizeOk, detail: `${input.bytes.length} bytes` })
    if (!sizeOk) issues.push('invalid_pdf_size')
  } else {
    checks.push({ id: 'pdf_signature', passed: true, detail: 'Artifact URL only; signature verified on download' })
  }

  const size = input.sizeBytes ?? input.bytes?.length ?? null
  if (size !== null) {
    const sizeOk = size > 1000
    checks.push({ id: 'size_positive', passed: sizeOk, detail: `${size} bytes` })
    if (!sizeOk) issues.push('artifact_too_small')
  }
  return { passed: issues.length === 0, checks, issues }
}
