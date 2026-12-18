# Dokumentasi API — FX Intelligence Backend

Base URL lokal: `http://localhost:3000`
Prefix API: `/api/v1`

---

## Format Response Standar

**Sukses:**
```json
{
  "success": true,
  "data": {},
  "meta": { "limit": 30, "nextCursor": "2026-12-18T12:00:00.000Z" }
}
```

**Gagal:**
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Data yang dikirim tidak valid.",
    "details": {
      "email": ["Format email tidak valid."]
    }
  }
}
```

### Kode Status & Error Umum
| HTTP | Code | Keterangan |
|---|---|---|
| 400 | `INVALID_JSON`, `INVALID_RESET_TOKEN`, `NO_PASSWORD_SET`, `CONVERSATION_EMPTY`, `NO_PENDING_ACTION` | Permintaan tidak valid secara logika |
| 401 | `UNAUTHORIZED`, `INVALID_CREDENTIALS`, `INVALID_REFRESH_TOKEN`, `REFRESH_TOKEN_REUSED`, `REFRESH_TOKEN_EXPIRED`, `GOOGLE_TOKEN_INVALID` | Token salah/kedaluwarsa atau kredensial salah |
| 404 | `NOT_FOUND`, `USER_NOT_FOUND`, `TODO_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `CONVERSATION_NOT_FOUND`, `MESSAGE_NOT_FOUND` | Resource tidak ditemukan atau origin ditolak |
| 409 | `EMAIL_EXISTS`, `CATEGORY_EXISTS`, `ACTION_ALREADY_DISMISSED`, `ACTION_ALREADY_SAVED` | Konflik data atau duplikat |
| 413 | `PAYLOAD_TOO_LARGE` | Ukuran body melebihi `AI_MAX_BODY_MB` |
| 415 | `ATTACHMENT_NOT_SUPPORTED` | Lampiran tidak didukung provider AI aktif |
| 422 | `VALIDATION_ERROR`, `PASSWORD_REQUIRED`, `CONFIRMATION_REQUIRED`, `NO_TODOS_SELECTED` | Validasi input Zod gagal |
| 429 | `RATE_LIMITED`, `DAILY_LIMIT_REACHED`, `AI_RATE_LIMITED` | Melebihi batas percobaan atau kuota harian |
| 502 | `AI_AUTH_ERROR`, `AI_UPSTREAM_ERROR`, `AI_BAD_OUTPUT` | Gangguan pada provider AI eksternal |
| 503 | `AI_NOT_CONFIGURED`, `GOOGLE_AUTH_NOT_CONFIGURED` | Env layanan belum dikonfigurasi |
| 504 | `AI_TIMEOUT` | Provider AI melebihi `AI_TIMEOUT_MS` |

---

## 1. Health & Connectivity (Publik)

- `GET /api/v1/hello` — Cek server hidup.
- `GET /api/v1/health` — Cek server + koneksi Neon PostgreSQL.

```bash
curl -s http://localhost:3000/api/v1/health
```

---

## 2. Autentikasi (`/api/v1/auth`)

- `POST /api/v1/auth/register` `{ fullName, email, password }` -> `201 { user, accessToken, refreshToken, expiresIn }`
- `POST /api/v1/auth/login` `{ email, password }` -> `200 { user, accessToken, refreshToken, expiresIn }`
- `POST /api/v1/auth/refresh` `{ refreshToken }` -> `200 { accessToken, refreshToken, expiresIn }` (rotasi + deteksi reuse `family_id`)
- `POST /api/v1/auth/logout` `{ refreshToken }` -> `200`
- `POST /api/v1/auth/logout-all` (Privat) -> `200`
- `POST /api/v1/auth/google` `{ idToken }` -> `200`
- `POST /api/v1/auth/forgot-password` `{ email }` -> `200`
- `POST /api/v1/auth/reset-password` `{ token, newPassword }` -> `200`

---

## 3. Pengguna (`/api/v1/users`) — Semua Privat

- `GET /api/v1/users/me`
- `PATCH /api/v1/users/me` `{ fullName?, avatarUrl?, timezone? }`
- `POST /api/v1/users/me/change-password` `{ currentPassword, newPassword, currentRefreshToken? }`
- `DELETE /api/v1/users/me` `{ password }` atau `{ confirm: "HAPUS" }`

---

## 4. Beranda Sapaan Harian (`/api/v1/home`) — Privat

### `GET /api/v1/home/greetings`
Mengembalikan 20 variasi sapaan harian sesuai bagian hari dan nama panggilan user (di-cache per `(user_id, local_date)`, tidak dihitung ke `AI_DAILY_LIMIT_PER_USER`). Jika AI gagal, mengembalikan 20 sapaan fallback (`source: "fallback"`) tanpa disimpan ke cache.
```bash
curl -s http://localhost:3000/api/v1/home/greetings \
  -H "Authorization: Bearer <ACCESS_TOKEN>"
```
- **Response `200`:**
```json
{
  "success": true,
  "data": {
    "date": "2026-12-18",
    "greetings": [{ "style": "hangat", "text": "Hai, lagi butuh teman mikir atau beresin sesuatu hari ini?" }],
    "source": "ai"
  }
}
```

---

## 5. Rencana Pengingat (`/api/v1/reminders`) — Privat

### `GET /api/v1/reminders/plan?days=7`
Menghasilkan jadwal notifikasi deterministik (menghormati jam tenang `22.00-06.30` lokal, maks 60 item) dengan teks yang ditulis AI dan di-cache di `reminder_texts`.
- **Jenis (`kind`):** `before_24h`, `before_3h`, `overdue`, `digest_morning`, `digest_evening`
```bash
curl -s "http://localhost:3000/api/v1/reminders/plan?days=7" \
  -H "Authorization: Bearer <ACCESS_TOKEN>"
```
- **Response `200`:**
```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "before_24h:uuid",
        "kind": "before_24h",
        "todoId": "uuid",
        "fireAt": "2026-12-18T11:00:00.000Z",
        "title": "Pengingat tugas",
        "body": "Kerjakan Kalkulus jatuh tempo BESOK, 10.00."
      }
    ]
  }
}
```

---

## 6. Kategori Todo (`/api/v1/todo-categories`) — Privat

### `GET /api/v1/todo-categories`
Mengambil daftar kategori user (otomatis seed `Kuliah`, `Kerja`, `Pribadi` bila masih kosong).

### `POST /api/v1/todo-categories`
- **Body:** `{ "name": "Kesehatan" }` (1–20 karakter)
- **Error:** `409 CATEGORY_EXISTS` bila sudah ada (tidak peka huruf besar-kecil).

### `DELETE /api/v1/todo-categories/:id`
Menghapus kategori dari daftar tanpa mengubah nilai teks `category` di tabel `todos`.

---

## 7. Todo List (`/api/v1/todos`) — Semua Privat

### `GET /api/v1/todos`
- **Query:** `tab=semua|hari_ini|selesai` (`hari_ini` = belum selesai jatuh tempo hari ini + yang sudah terlewat), `status`, `category`, `q`, `from`, `to`, `limit` (1–100), `offset`, `cursor`.

### `POST /api/v1/todos`
- **Body:** `{ "title": "...", "description"?: "...", "deadline"?: "2026-12-19T10:00:00+07:00", "deadlineHasTime"?: true, "category"?: "Pribadi", "estimatedMinutes"?: 45 }`

### `GET /api/v1/todos/:id`, `PATCH /api/v1/todos/:id`, `PATCH /api/v1/todos/:id/toggle`, `DELETE /api/v1/todos/:id`, `POST /api/v1/todos/bulk`

### `POST /api/v1/todos/extract`
Mengekstrak teks natural menjadi draft todo (dengan `deadlineHasTime`).

### `POST /api/v1/todos/analyze`
Menganalisis todo belum selesai memakai field `relative`, `daysUntil`, `hoursUntil`, `overdue`.

---

## 8. Chat & Riwayat (`/api/v1/chat`) — Semua Privat

### `GET /api/v1/chat/conversations?q=&limit=&cursor=`
Urut `pinned_at DESC NULLS LAST, last_message_at DESC`. Jika `q` diisi (min 2 karakter), mencari di `title` dan isi pesan serta mengembalikan `snippet` (maks 30 hasil).

### `POST /api/v1/chat/conversations`
Body opsional `{}`. Membuat percakapan dengan `title: null`.

### `PATCH /api/v1/chat/conversations/:id`
- **Body:** `{ "title"?: "Judul Baru", "pinned"?: true }`
- Mengisi `title` otomatis mengunci judul (`titleLocked: true`) agar AI tidak menimpanya.

### `DELETE /api/v1/chat/conversations/:id`

### `GET /api/v1/chat/conversations/:id/messages`

### `POST /api/v1/chat/conversations/:id/messages`
Asisten terpadu yang membaca seluruh konteks todo & kategori user.
- **Body:** `{ "content": "...", "attachments"?: [...], "stream": true }`
- **Event SSE (`stream: true`) berurutan:**
  1. `event: meta` -> `{"conversationId":"...","userMessageId":"..."}`
  2. `event: status` -> `{"phase":"thinking"}` (segera dikirim)
  3. `event: delta` -> `{"text":"..."}`
  4. `event: status` -> `{"phase":"preparing_todos"}` (opsional jika AI menyiapkan blok `taskmate-todos`)
  5. `event: action` -> `{"messageId":"...","type":"propose_todos","status":"pending","todos":[...]}`
  6. `event: done` -> `{"assistantMessageId":"...","model":"...","finishReason":"stop","usage":{...}}`
  7. `event: title` -> `{"conversationId":"...","title":"..."}` (bila judul baru saja dibuat AI secara paralel)
  8. `event: error` -> `{"code":"...","message":"..."}`

```bash
curl -N -X POST http://localhost:3000/api/v1/chat/conversations/<CONV_ID>/messages \
  -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"content":"Besok jam 10 ada tugas kalkulus","stream":true}'
```

### `POST /api/v1/chat/messages/:id/action/confirm`
Menyimpan usulan tugas AI secara atomik dan idempoten.
- **Body opsional:** `{ "selected": [0, 1] }` (indeks item yang dicentang; kosong = semua).
- **Response `201`:** `{ "alreadySaved": false, "status": "saved", "savedTodoIds": ["..."], "todos": [...] }`

### `POST /api/v1/chat/messages/:id/action/dismiss`
Menandai usulan tugas sebagai dibatalkan (`status: "dismissed"`).

### `POST /api/v1/chat/conversations/:id/generate-title`, `POST /api/v1/chat/conversations/:id/regenerate`, `DELETE /api/v1/chat/messages/:id`

---

## 9. AI Generik (`/api/v1/ai`) — Privat

- `POST /api/v1/ai/generate` `{ system?, messages, temperature?, maxOutputTokens?, responseFormat?, stream? }`
