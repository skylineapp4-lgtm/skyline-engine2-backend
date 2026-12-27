import { loadEnvFile } from '../server/config/load-env'

loadEnvFile()

async function main() {
  const { connectDb, disconnectDb } = await import('../server/db/mongoose')
  const { ensureIndexes, initializeWorkspace } = await import('../server/services/workspace')
  await connectDb()
  await initializeWorkspace('init-script')
  await ensureIndexes()
  console.log('[v0] Database indexes and default workspace data are up to date')
  await disconnectDb()
}

main().catch((err) => {
  console.error('[v0] init-db failed:', err)
  process.exit(1)
})
