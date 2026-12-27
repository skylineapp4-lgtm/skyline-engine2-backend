import { serve } from '@hono/node-server'
import { loadEnvFile } from './config/load-env'

loadEnvFile()

async function main() {
  const { app } = await import('./app')
  const port = Number(process.env.PORT || 8080)
  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`[v0] Skyline API listening on port ${info.port}`)
  })
}

main().catch((err) => {
  console.error('[v0] server failed to start:', err)
  process.exit(1)
})
