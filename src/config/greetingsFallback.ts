// 20 sapaan statis bawaan bahasa Indonesia (tanpa emoji, tanpa Markdown, maks 90 karakter)

export interface GreetingItem {
  style: string;
  text: string;
}

export const FALLBACK_GREETINGS: GreetingItem[] = [
  { style: 'hangat', text: 'Hai, lagi butuh teman mikir atau beresin sesuatu hari ini?' },
  { style: 'singkat', text: 'Ada rencana apa hari ini? Ceritakan saja.' },
  { style: 'sopan', text: 'Selamat datang kembali. Ada yang bisa saya bantu sekarang?' },
  { style: 'santai', text: 'Santai dulu sejenak. Mau mulai dari hal yang mana?' },
  { style: 'motivasional', text: 'Langkah kecil hari ini tetap berarti. Yuk mulai bersama.' },
  { style: 'tenang', text: 'Tarik napas dulu. Apa yang paling ingin kamu bereskan hari ini?' },
  { style: 'sahabat', text: 'Kalau kepala lagi penuh, tuang saja di sini biar lebih ringan.' },
  { style: 'terstruktur', text: 'Siap merapikan rencana dan catatanmu. Mau bahas apa?' },
  { style: 'puitis', text: 'Hari masih panjang untuk ditata pelan-pelan. Mau mulai dari mana?' },
  { style: 'penyiar', text: 'Halo pendengar setia! Topik apa yang mau kita ulas kali ini?' },
  { style: 'humoris', text: 'Otak penuh tab terbuka? Sini kubantu tutup satu per satu.' },
  { style: 'pelatih', text: 'Fokus satu target dulu, sisanya menyusul. Siap bergerak?' },
  { style: 'gaul', text: 'Lagi mager atau lagi ngebut? Aku siap nemenin dua-duanya.' },
  { style: 'reflektif', text: 'Apa satu hal paling penting yang ingin selesai hari ini?' },
  { style: 'pantun', text: 'Minum teh hangat di tepi jendela, yuk kita bereskan rencana bersama.' },
  { style: 'praktis', text: 'Ketik tugas, pertanyaan, atau ceritamu langsung di bawah.' },
  { style: 'ramah', text: 'Senang melihatmu lagi. Ada ide atau tugas yang mau dibahas?' },
  { style: 'fokus', text: 'Satu langkah jelas lebih baik dari seribu rencana. Mulai yuk.' },
  { style: 'ringan', text: 'Nggak harus sempurna hari ini, yang penting jalan. Mau dibantu apa?' },
  { style: 'sigap', text: 'FX Intelligence siap mendengarkan dan membantu kapan pun kamu butuh.' },
];
