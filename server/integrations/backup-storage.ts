import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { getEnv } from '../config/env'
import { ConfigError } from '../core/errors'

export type BackupProvider = 's3' | 'vercel-blob' | 'local'

export function backupProvider(): BackupProvider {
  const raw = getEnv('BACKUP_STORAGE_PROVIDER', 'local').toLowerCase()
  if (raw === 's3' || raw === 'vercel-blob') return raw
  return 'local'
}

export function backupStorageStatus(): { configured: boolean; provider: BackupProvider; reason: string } {
  const provider = backupProvider()
  if (!getEnv('BACKUP_ENCRYPTION_KEY')) {
    return { configured: false, provider, reason: 'BACKUP_ENCRYPTION_KEY is required to encrypt backups' }
  }
  if (provider === 's3') {
    const ok = !!getEnv('BACKUP_STORAGE_BUCKET') && !!getEnv('BACKUP_STORAGE_ACCESS_KEY') && !!getEnv('BACKUP_STORAGE_SECRET_KEY')
    return { configured: ok, provider, reason: ok ? '' : 'S3 requires bucket, access key and secret key' }
  }
  if (provider === 'vercel-blob') {
    const ok = !!getEnv('BLOB_READ_WRITE_TOKEN')
    return { configured: ok, provider, reason: ok ? '' : 'Vercel Blob token is not configured' }
  }
  return { configured: true, provider, reason: '' }
}

export async function putBackupArtifact(name: string, data: Buffer): Promise<{ location: string; provider: BackupProvider }> {
  const provider = backupProvider()
  if (provider === 's3') {
    const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3')
    const client = new S3Client({
      region: getEnv('BACKUP_STORAGE_REGION', 'us-east-1'),
      credentials: {
        accessKeyId: getEnv('BACKUP_STORAGE_ACCESS_KEY'),
        secretAccessKey: getEnv('BACKUP_STORAGE_SECRET_KEY'),
      },
    })
    const key = `skyline-backups/${name}`
    await client.send(
      new PutObjectCommand({
        Bucket: getEnv('BACKUP_STORAGE_BUCKET'),
        Key: key,
        Body: data,
        ContentType: 'application/octet-stream',
      }),
    )
    return { location: `s3://${getEnv('BACKUP_STORAGE_BUCKET')}/${key}`, provider }
  }
  if (provider === 'vercel-blob') {
    const { put } = await import('@vercel/blob')
    const blob = await put(`skyline-backups/${name}`, data, {
      access: 'private',
      addRandomSuffix: false,
      token: getEnv('BLOB_READ_WRITE_TOKEN'),
      contentType: 'application/octet-stream',
    })
    return { location: blob.url, provider }
  }
  const dir = getEnv('BACKUP_LOCAL_DIR', path.join(process.cwd(), '.skyline-backups'))
  await mkdir(dir, { recursive: true })
  const fullPath = path.join(dir, name)
  await writeFile(fullPath, data)
  return { location: fullPath, provider }
}

export async function getBackupArtifact(location: string, provider: BackupProvider): Promise<Buffer> {
  if (provider === 's3') {
    const match = location.match(/^s3:\/\/([^/]+)\/(.+)$/)
    if (!match) throw new ConfigError('Unrecognised S3 backup location')
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3')
    const client = new S3Client({
      region: getEnv('BACKUP_STORAGE_REGION', 'us-east-1'),
      credentials: {
        accessKeyId: getEnv('BACKUP_STORAGE_ACCESS_KEY'),
        secretAccessKey: getEnv('BACKUP_STORAGE_SECRET_KEY'),
      },
    })
    const res = await client.send(new GetObjectCommand({ Bucket: match[1], Key: match[2] }))
    const bytes = await res.Body?.transformToByteArray()
    if (!bytes) throw new ConfigError('Empty S3 backup object')
    return Buffer.from(bytes)
  }
  if (provider === 'vercel-blob') {
    const res = await fetch(location, { headers: { Authorization: `Bearer ${getEnv('BLOB_READ_WRITE_TOKEN')}` } })
    if (!res.ok) throw new ConfigError(`Blob download failed with HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  return readFile(location)
}
