import 'dotenv/config'
import { serve } from '@hono/node-server'
import app from './src/index.ts'

serve({
  fetch: app.fetch,
  port: 3000,
}, (info) => {
  console.log(`Server jalan di http://localhost:${info.port}`)
})