import { Hono } from 'hono'

const app = new Hono().basePath('/api')

app.get('/hello', (c) => {
  return c.json({ message: 'Backend Hono jalan!' })
})

app.post('/chat', async (c) => {
  const { prompt } = await c.req.json()

  // Nanti logika panggilan ke Gemini API ditaruh di sini
  return c.json({ reply: `Halo! Kamu kirim: ${prompt}` })
})

export default app