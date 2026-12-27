import os from 'node:os'
import { loadEnvFile } from './config/load-env'

loadEnvFile()

async function main() {
  // Imports happen after env is loaded so configuration resolves correctly.
  const { connectDb } = await import('./db/mongoose')
  const { runNextJob } = await import('./services/jobs')
  const { ensurePeriodicJobs } = await import('./jobs/handlers')

  const uri = process.env.MONGODB_URI
  if (!uri) {
    console.error('[v0] Skyline worker cannot start: MONGODB_URI is not configured')
    process.exit(1)
  }
  await connectDb(uri)
  const workerId = `worker-${os.hostname()}-${process.pid}`
  console.log(`[v0] Skyline worker started (${workerId})`)

  let stopping = false
  const stop = () => {
    stopping = true
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  let lastPeriodic = 0
  while (!stopping) {
    try {
      if (Date.now() - lastPeriodic > 10_000) {
        await ensurePeriodicJobs(workerId)
        lastPeriodic = Date.now()
      }
      const outcome = await runNextJob(workerId)
      if (outcome === 'idle') await new Promise((resolve) => setTimeout(resolve, 2000))
    } catch (err) {
      console.error('[v0] worker loop error:', (err as Error).message)
      await new Promise((resolve) => setTimeout(resolve, 4000))
    }
  }
  console.log('[v0] Skyline worker stopped')
  process.exit(0)
}

main().catch((err) => {
  console.error('[v0] worker fatal error:', err)
  process.exit(1)
})
