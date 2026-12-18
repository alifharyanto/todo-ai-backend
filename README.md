# To-Do AI Backend (Hono + Vercel)

Backend API ringan menggunakan [Hono](https://hono.dev/) dan TypeScript untuk aplikasi React Native AI Chatbot.

## Struktur Folder

```text
backend/
├── src/
│   ├── index.ts       # Entry point utama Hono (dibaca langsung oleh Vercel)
│   └── routes/        # (Opsional) Pemisahan file route per fitur (chat, todos, dll)
├── dev.ts             # Server khusus untuk menjalankan di lokal
├── .gitignore
└── package.json