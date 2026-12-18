import assert from 'node:assert/strict';
import {
  dayPart,
  daysUntil,
  hoursUntil,
  isOverdue,
  nowReadable,
  relativeLabel,
} from './relativeDate.js';

const TZ = 'Asia/Jakarta';
const NOW = '2026-12-18T14:00:00+07:00'; // Jumat

const cases: Array<{
  name: string;
  deadline: string;
  hasTime: boolean;
  expected: string;
}> = [
  {
    name: 'Lewat 5 jam di hari yang sama',
    deadline: '2026-12-18T09:00:00+07:00',
    hasTime: true,
    expected: 'TERLEWAT 5 JAM',
  },
  {
    name: 'Lewat 25 menit',
    deadline: '2026-12-18T13:35:00+07:00',
    hasTime: true,
    expected: 'TERLEWAT 25 MENIT',
  },
  {
    name: 'Hari ini jam 16.00',
    deadline: '2026-12-18T16:00:00+07:00',
    hasTime: true,
    expected: 'HARI INI, 16.00',
  },
  {
    name: 'Hari ini tanpa jam',
    deadline: '2026-12-18T23:59:00+07:00',
    hasTime: false,
    expected: 'HARI INI',
  },
  {
    name: 'Besok jam 10.00',
    deadline: '2026-12-19T10:00:00+07:00',
    hasTime: true,
    expected: 'BESOK, 10.00',
  },
  {
    name: 'Besok tanpa jam',
    deadline: '2026-12-19T23:59:00+07:00',
    hasTime: false,
    expected: 'BESOK',
  },
  {
    name: 'Lusa jam 10.00',
    deadline: '2026-12-20T10:00:00+07:00',
    hasTime: true,
    expected: 'LUSA, 10.00',
  },
  {
    name: 'Selasa 22 Des jam 08.00 (3-6 hari)',
    deadline: '2026-12-22T08:00:00+07:00',
    hasTime: true,
    expected: 'SELASA, 08.00',
  },
  {
    name: '28 Des jam 08.00 (> 6 hari, tahun sama)',
    deadline: '2026-12-28T08:00:00+07:00',
    hasTime: true,
    expected: '28 DES, 08.00',
  },
  {
    name: 'Tahun berbeda (5 Jan 2027)',
    deadline: '2027-01-05T08:00:00+07:00',
    hasTime: true,
    expected: '5 JAN 2027, 08.00',
  },
  {
    name: 'Terlewat 2 hari (16 Des 10:00)',
    deadline: '2026-12-16T10:00:00+07:00',
    hasTime: true,
    expected: 'TERLEWAT 2 HARI',
  },
];

for (const tc of cases) {
  const actual = relativeLabel(tc.deadline, tc.hasTime, NOW, TZ);
  assert.equal(actual, tc.expected, `Gagal pada kasus "${tc.name}": dapat "${actual}", harap "${tc.expected}"`);
}

assert.equal(daysUntil('2026-12-19T01:00:00+07:00', NOW, TZ), 1);
assert.equal(hoursUntil('2026-12-18T16:30:00+07:00', NOW), 2.5);
assert.equal(isOverdue('2026-12-18T23:59:00+07:00', false, NOW, TZ), false);
assert.equal(isOverdue('2026-12-17T23:59:00+07:00', false, NOW, TZ), true);
assert.equal(dayPart(NOW, TZ), 'siang');
assert.equal(nowReadable(NOW, TZ), 'Jumat, 18 Desember 2026, 14.00 WIB');

console.log(`Semua ${cases.length + 6} assertion unit test relativeDate LULUS.`);
