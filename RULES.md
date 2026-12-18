# Backend & Database Rules — To-Do AI

Ikuti aturan ini setiap kali menulis kode backend, membuat endpoint API, atau mengubah skema database.

## 1. Tech Stack & Struktur Folder
- **Framework:** Hono (TypeScript, deployed on Vercel)
- **Database:** Neon PostgreSQL (`@neondatabase/serverless`)
- **Local Dev:** `npx tsx watch dev.ts`
- **Entry Point:** `src/index.ts` hanya untuk mendaftarkan route (`app.route()`). Jangan menaruh logika bisnis atau query database di sini.
- **Database Client:** `src/db.ts` adalah satu-satunya tempat koneksi Neon (`export const sql`).
- **Routes:** Semua endpoint API wajib dipisah per fitur di dalam `src/routes/` (contoh: `users.ts`, `todos.ts`, `chat.ts`) dengan prefix `/api/v1/`.
- **Dilarang:** Membuat folder `api/` atau file `vercel.json` dengan `rewrites` ke `/api`.

## 2. Aturan Folder & Penamaan Migrations (`db/migrations/`)
Semua file SQL wajib dikelompokkan berdasarkan **tanggal** dan **domain tabel**:

1. **Format Folder Tanggal:**
   Gunakan format `dbDDMMYYYY` di dalam `db/migrations/`.
   - Contoh: `db/migrations/db18122026/`
   - Jika pekerjaan berlanjut di hari yang berbeda, **wajib buat folder tanggal baru** (contoh: `db/migrations/db19122026/`).

2. **Format File SQL (Per Domain):**
   Di dalam folder tanggal, gunakan ekstensi `.sql` dengan angka urut 3 digit + nama domain tabel:
   - `001_user.sql` — Semua yang berkaitan dengan user, profil, atau autentikasi.
   - `002_todos.sql` — Semua yang berkaitan dengan daftar to-do.
   - `003_chat_messages.sql` — Semua yang berkaitan dengan riwayat chat AI.

3. **Aturan Edit & Timpa File SQL:**
   - **Di hari yang sama:** Jika ada perubahan atau penambahan kolom untuk domain yang sama (misalnya `users`), **edit/timpa langsung** file `001_user.sql` di dalam folder tanggal hari itu. Jangan membuat file baru dengan topik yang sama di hari yang sama.
   - **Di hari yang berbeda:** Buat folder tanggal baru, lalu buat file dengan nama domain yang relevan (misal `db19122026/001_user.sql`) berisi perintah `ALTER TABLE ...` (gunakan `IF NOT EXISTS` / `IF EXISTS` agar aman dijalankan ulang).
   - **Jangan** pernah menulis `DROP TABLE schema_migrations` di dalam file migrasi.
   - Selalu gunakan query yang aman (idempotent) seperti:
     - `CREATE TABLE IF NOT EXISTS ...`
     - `ALTER TABLE ... ADD COLUMN IF NOT EXISTS ...`

## 3. Aturan Query & Keamanan Backend
- Selalu `import { sql } from '../db'` di dalam file route.
- Gunakan parameterized query lewat tagged template literal `` sql`...` `` untuk mencegah SQL Injection.
- Selalu bungkus operasi database dalam blok `try { ... } catch (error) { ... }` dan kembalikan response JSON yang jelas dengan status code HTTP yang sesuai.