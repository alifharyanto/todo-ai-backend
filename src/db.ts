import { neon } from '@neondatabase/serverless'

const databaseUrl = process.env.DATABASE_URL

if (!databaseUrl) {
  throw new Error('DATABASE_URL belum diatur di .env atau Environment Variables!')
}

export const sql = neon(databaseUrl)