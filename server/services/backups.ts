import mongoose from 'mongoose'
import { BackupRecord } from '../models'
import { getEnv } from '../config/env'
import { decryptSecretText, encryptSecret, sha256Hex } from '../core/crypto'
import { ConfigError } from '../core/errors'
import { backupStorageStatus, getBackupArtifact, putBackupArtifact } from '../integrations/backup-storage'
import { audit } from './audit'
import { notifyCeo } from './notifications'

function serializeValue(value: any): any {
  if (value === null || value === undefined) return value ?? null
  if (value instanceof Date) return { $date: value.toISOString() }
  if (Buffer.isBuffer(value)) return { $binary: value.toString('base64') }
  if (typeof value === 'bigint') return { $numberLong: value.toString() }
  if (Array.isArray(value)) return value.map(serializeValue)
  if (typeof value === 'object') {
    if (value instanceof mongoose.Types.ObjectId) return { $oid: value.toHexString() }
    if (typeof value.toHexString === 'function' && value._bsontype === 'ObjectId') return { $oid: value.toHexString() }
    if (value._bsontype === 'Binary') {
      const buf = Buffer.from(value.buffer ?? value.value?.() ?? [])
      return { $binary: buf.toString('base64') }
    }
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) out[k] = serializeValue(v)
    return out
  }
  return value
}

function reviveValue(value: any): any {
  if (value === null || value === undefined) return value ?? null
  if (Array.isArray(value)) return value.map(reviveValue)
  if (typeof value === 'object') {
    if (typeof value.$oid === 'string') return new mongoose.Types.ObjectId(value.$oid)
    if (typeof value.$date === 'string') return new Date(value.$date)
    if (typeof value.$binary === 'string') return Buffer.from(value.$binary, 'base64')
    if (typeof value.$numberLong === 'string') return Number(value.$numberLong)
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) out[k] = reviveValue(v)
    return out
  }
  return value
}

function databaseName(uri: string): string | null {
  const match = uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/)
  return match?.[1] ?? null
}

export async function runBackup(triggeredBy = 'scheduler'): Promise<any> {
  const storage = backupStorageStatus()
  const encryptionKey = getEnv('BACKUP_ENCRYPTION_KEY')
  if (!storage.configured || !encryptionKey) {
    const record = await BackupRecord.create({
      type: 'backup',
      status: 'not_configured',
      finishedAt: new Date(),
      error: !encryptionKey ? 'BACKUP_ENCRYPTION_KEY is not configured' : storage.reason,
      storageProvider: storage.provider,
      triggeredBy,
    })
    await notifyCeo({
      type: 'backup_failed',
      priority: 'important',
      title: 'Backup could not run: storage not configured',
      body: !encryptionKey ? 'BACKUP_ENCRYPTION_KEY is required to encrypt backups.' : storage.reason,
      link: '/ceo/system',
      dedupeKey: `backup-not-configured:${new Date().toISOString().slice(0, 13)}`,
    })
    return record.toObject()
  }
  const record = await BackupRecord.create({ type: 'backup', status: 'running', storageProvider: storage.provider, triggeredBy })
  try {
    const db = mongoose.connection.db
    if (!db) throw new Error('Database is not connected')
    const collectionInfos = await db.listCollections().toArray()
    const names = collectionInfos.map((c) => c.name).filter((n) => !n.startsWith('system.')).sort()
    const collections: Record<string, any[]> = {}
    let total = 0
    for (const name of names) {
      const docs = await db.collection(name).find({}).toArray()
      collections[name] = docs.map(serializeValue)
      total += docs.length
    }
    const snapshot = {
      $format: 'skyline-backup-v1',
      createdAt: new Date().toISOString(),
      database: db.databaseName,
      collections,
      counts: Object.fromEntries(names.map((n) => [n, collections[n].length])),
    }
    const json = Buffer.from(JSON.stringify(snapshot), 'utf8')
    const checksum = sha256Hex(json)
    const encrypted = encryptSecret(json, encryptionKey)
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
    const { location } = await putBackupArtifact(`skyline-backup-${stamp}.skybackup`, Buffer.from(encrypted, 'utf8'))
    record.status = 'succeeded'
    record.finishedAt = new Date()
    record.sizeBytes = json.length
    record.checksum = checksum
    record.location = location
    record.collections = names
    record.verification = { documents: total, collections: names.length }
    await record.save()
    await audit({ actorType: triggeredBy === 'scheduler' ? 'system' : 'user', actorName: triggeredBy, action: 'backup.completed', entityType: 'backup', entityId: String(record._id), summary: `Encrypted backup created (${names.length} collections, ${total} documents, ${json.length} bytes)`, metadata: { provider: storage.provider } })
    return record.toObject()
  } catch (err) {
    record.status = 'failed'
    record.finishedAt = new Date()
    record.error = (err as Error).message.slice(0, 1000)
    await record.save()
    await notifyCeo({
      type: 'backup_failed',
      priority: 'critical',
      title: 'Backup failed',
      body: (err as Error).message,
      link: '/ceo/system',
      dedupeKey: `backup-failed:${record._id}`,
    })
    return record.toObject()
  }
}

export async function runRestoreTest(triggeredBy = 'scheduler'): Promise<any> {
  const restoreUri = getEnv('MONGODB_RESTORE_TEST_URI')
  const encryptionKey = getEnv('BACKUP_ENCRYPTION_KEY')
  const mainDb = databaseName(getEnv('MONGODB_URI'))
  const record = await BackupRecord.create({ type: 'restore_test', status: 'running', triggeredBy })
  try {
    if (!restoreUri) throw new ConfigError('MONGODB_RESTORE_TEST_URI is not configured (a separate non-production database is required)')
    if (!encryptionKey) throw new ConfigError('BACKUP_ENCRYPTION_KEY is not configured')
    if (mainDb && databaseName(restoreUri) === mainDb) {
      throw new ConfigError('MONGODB_RESTORE_TEST_URI points at the production database; restore tests refuse to overwrite it')
    }
    const source = await BackupRecord.findOne({ type: 'backup', status: 'succeeded' }).sort({ finishedAt: -1 }).lean() as any
    if (!source?.location) throw new ConfigError('No successful backup is available to restore')
    const encryptedBuf = await getBackupArtifact(source.location, source.storageProvider)
    const jsonBuf = Buffer.from(decryptSecretText(encryptedBuf.toString('utf8'), encryptionKey), 'utf8')
    const checksum = sha256Hex(jsonBuf)
    if (source.checksum && checksum !== source.checksum) {
      throw new Error('Backup checksum mismatch: artifact integrity could not be verified')
    }
    const snapshot = JSON.parse(jsonBuf.toString('utf8'))
    const conn = mongoose.createConnection(restoreUri, { serverSelectionTimeoutMS: 8000 })
    try {
      await conn.asPromise()
      const targetDb = conn.db
      if (!targetDb) throw new Error('Restore target database is unavailable')
      // Atlas database users are typically not allowed to drop databases, so clear collections instead.
      const existingCollections = await targetDb.listCollections().toArray()
      for (const info of existingCollections) {
        if (info.name.startsWith('system.')) continue
        try {
          await targetDb.collection(info.name).drop()
        } catch {
          await targetDb.collection(info.name).deleteMany({})
        }
      }
      const verifiedCounts: Record<string, { expected: number; actual: number }> = {}
      let verifiedOk = true
      for (const [name, docs] of Object.entries(snapshot.collections as Record<string, any[]>)) {
        if ((docs as any[]).length === 0) {
          verifiedCounts[name] = { expected: 0, actual: 0 }
          continue
        }
        const revived = (docs as any[]).map(reviveValue)
        await targetDb.collection(name).insertMany(revived as any[])
        const actual = await targetDb.collection(name).countDocuments()
        verifiedCounts[name] = { expected: docs.length, actual }
        if (actual !== docs.length) verifiedOk = false
      }
      if (!verifiedOk) throw new Error('Restored document counts do not match the backup')
      record.status = 'succeeded'
      record.finishedAt = new Date()
      record.checksum = checksum
      record.sizeBytes = jsonBuf.length
      record.location = source.location
      record.storageProvider = source.storageProvider
      record.collections = Object.keys(snapshot.collections)
      record.verification = { ok: true, sourceBackupId: String(source._id), counts: verifiedCounts, restoredDatabase: targetDb.databaseName }
      await record.save()
      await audit({ actorType: triggeredBy === 'scheduler' ? 'system' : 'user', actorName: triggeredBy, action: 'backup.restore_tested', entityType: 'backup', entityId: String(record._id), summary: `Restore test succeeded: ${Object.keys(snapshot.collections).length} collections verified against backup ${source._id}` })
      return record.toObject()
    } finally {
      await conn.close().catch(() => undefined)
    }
  } catch (err) {
    record.status = 'failed'
    record.finishedAt = new Date()
    record.error = (err as Error).message.slice(0, 1000)
    await record.save()
    await notifyCeo({
      type: 'restore_test_failed',
      priority: 'important',
      title: 'Backup restore test failed',
      body: (err as Error).message,
      link: '/ceo/system',
      dedupeKey: `restore-test-failed:${record._id}`,
    })
    return record.toObject()
  }
}

export async function listBackups() {
  return BackupRecord.find({}).sort({ startedAt: -1 }).limit(30).lean()
}
