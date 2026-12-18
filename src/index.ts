import { Hono } from 'hono'

const app = new Hono()

// Halaman utama (biar pas dibuka di https://fxdev-fxintelligence.vercel.app/ nggak 404)
app.get('/', (c) => {
  return c.json({ message: 'FX Intelligence AI Backend Running!' })
})

// Endpoint tes
app.get('/api/v1/hello', (c) => {
  return c.json({ message: 'Hello from FX Intelligence!' })
})

export default app