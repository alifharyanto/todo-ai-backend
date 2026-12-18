import { Hono } from 'hono'
import { sql } from './db'

const app = new Hono()

app.get('/', (c) => {
  return c.json({ message: 'FX Intelligence AI Backend Running!' })
})

app.get('/api/v1/hello', (c) => {
  return c.json({ message: 'Hello from FX Intelligence!' })
})

app.get('/api/v1/test-db', async (c) => {
  try {
    const result = await sql`SELECT NOW() as current_time`
    return c.json({
      status: 'connected',
      time: result[0].current_time,
    })
  } catch (error) {
    return c.json({ status: 'error', message: String(error) }, 500)
  }
})

export default app