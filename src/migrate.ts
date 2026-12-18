import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from './db.js';

interface MigrationEntry {
  key: string;
  fullPath: string;
  sortOrder: string;
}

/**
 * Mengurai nama folder dbDDMMYYYY menjadi key urutan kronologis YYYYMMDD.
 */
function parseDateFolderSortKey(folderName: string): string | null {
  const match = folderName.match(/^db(\d{2})(\d{2})(\d{4})$/);
  if (!match) return null;
  const [, dd, mm, yyyy] = match;
  return `${yyyy}${mm}${dd}`;
}

/**
 * Menghapus komentar baris (--) agar split query berdasarkan ';' aman dari tanda ';' di komentar.
 */
function splitSqlStatements(rawQuery: string): string[] {
  const withoutLineComments = rawQuery
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  return withoutLineComments
    .split(';')
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}

async function migrate() {
  try {
    const migrationsDir = path.join(process.cwd(), 'db', 'migrations');
    if (!fs.existsSync(migrationsDir)) {
      console.log('Folder db/migrations tidak ditemukan. Buat foldernya dulu ya!');
      return;
    }

    // Buat tabel pencatat riwayat migrasi (idempotent, jangan pernah DROP TABLE schema_migrations)
    await sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;
    await sql`
      ALTER TABLE schema_migrations
      ADD COLUMN IF NOT EXISTS checksum TEXT;
    `;

    const appliedRows = await sql`SELECT filename, checksum FROM schema_migrations`;
    const appliedMap = new Map<string, string | null>(
      appliedRows.map((row) => [
        String(row.filename),
        row.checksum ? String(row.checksum) : null,
      ]),
    );

    // Ambil semua subfolder dbDDMMYYYY dan urutkan berdasarkan tanggal (YYYYMMDD)
    const folders = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        name: entry.name,
        dateKey: parseDateFolderSortKey(entry.name),
      }))
      .filter((item): item is { name: string; dateKey: string } => item.dateKey !== null)
      .sort((a, b) => a.dateKey.localeCompare(b.dateKey));

    const entries: MigrationEntry[] = [];
    for (const folder of folders) {
      const folderPath = path.join(migrationsDir, folder.name);
      const sqlFiles = fs
        .readdirSync(folderPath)
        .filter((file) => file.endsWith('.sql'))
        .sort((a, b) => {
          const numA = Number.parseInt(a.split('_')[0] ?? '0', 10);
          const numB = Number.parseInt(b.split('_')[0] ?? '0', 10);
          if (!Number.isNaN(numA) && !Number.isNaN(numB) && numA !== numB) {
            return numA - numB;
          }
          return a.localeCompare(b);
        });

      for (const file of sqlFiles) {
        entries.push({
          key: `${folder.name}/${file}`,
          fullPath: path.join(folderPath, file),
          sortOrder: `${folder.dateKey}-${file}`,
        });
      }
    }

    if (entries.length === 0) {
      console.log('Belum ada file .sql di dalam folder dbDDMMYYYY.');
      return;
    }

    console.log(`Menemukan ${entries.length} file migrasi. Mengecek status...`);

    let executedCount = 0;

    for (const entry of entries) {
      const rawQuery = fs.readFileSync(entry.fullPath, 'utf-8').trim();
      if (!rawQuery) {
        console.log(`Skip (file kosong): ${entry.key}`);
        continue;
      }

      const checksum = crypto.createHash('sha256').update(rawQuery).digest('hex');
      const prevChecksum = appliedMap.get(entry.key);

      if (appliedMap.has(entry.key) && prevChecksum === checksum) {
        console.log(`Skip (sudah diterapkan): ${entry.key}`);
        continue;
      }

      console.log(
        prevChecksum
          ? `Menjalankan ulang (file diperbarui): ${entry.key}...`
          : `Menjalankan: ${entry.key}...`,
      );

      const statements = splitSqlStatements(rawQuery);
      for (const stmt of statements) {
        await sql.query(stmt);
      }

      await sql`
        INSERT INTO schema_migrations (filename, checksum)
        VALUES (${entry.key}, ${checksum})
        ON CONFLICT (filename)
        DO UPDATE SET
          checksum = EXCLUDED.checksum,
          applied_at = CURRENT_TIMESTAMP
      `;
      executedCount++;
    }

    console.log(`Selesai! ${executedCount} migrasi baru/diperbarui berhasil dijalankan.`);
  } catch (error) {
    console.error('Terjadi error saat migrasi:', error);
    process.exit(1);
  }
}

void migrate();
