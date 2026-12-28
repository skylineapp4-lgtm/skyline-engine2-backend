import mongoose from 'mongoose'
mongoose.set('bufferCommands', false);

const globalCache = globalThis as unknown as {
  __skylineMongoose?: {
    uri: string | null
    promise: Promise<typeof mongoose> | null
  }
}

if (!globalCache.__skylineMongoose) {
  globalCache.__skylineMongoose = { uri: null, promise: null }
}

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super('MONGODB_URI is not configured')
    this.name = 'DatabaseNotConfiguredError'
  }
}

export async function connectDb(uriOverride?: string): Promise<typeof mongoose> {
  const uri = uriOverride ?? process.env.MONGODB_URI
  if (!uri) throw new DatabaseNotConfiguredError()
  const cache = globalCache.__skylineMongoose!
  if (mongoose.connection.readyState === 1 && cache.uri === uri) return mongoose
  if (cache.promise && cache.uri === uri) return cache.promise
  cache.uri = uri
  cache.promise = mongoose
    .connect(uri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 10, dbName: dbNameFromUri(uri) })
    .catch((err) => {
      cache.promise = null
      cache.uri = null
      throw err
    })
  return cache.promise
}

/** Reuses the active connection (e.g. a test database) and only connects when none exists. */
export async function ensureDb(): Promise<void> {
  if (mongoose.connection.readyState === 1) return
  await connectDb()
}

export async function disconnectDb(): Promise<void> {
  const cache = globalCache.__skylineMongoose!
  cache.promise = null
  cache.uri = null
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect()
}

export function isDbConnected(): boolean {
  return mongoose.connection.readyState === 1
}

/** Returns the URI pointed at a different database name (used for tests). */
export function withDatabaseName(uri: string, dbName: string): string {
  const match = uri.match(/^(mongodb(?:\+srv)?:\/\/[^/]+)(?:\/[^?]*)?(\?.*)?$/)
  if (!match) return uri
  return `${match[1]}/${dbName}${match[2] ?? ''}`
}

function dbNameFromUri(uri: string): string | undefined {
  const match = uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/)
  return match?.[1] || undefined
}
