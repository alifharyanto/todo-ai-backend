import nodemailer from 'nodemailer';
import { getEnv } from '../config/env.js';

export interface SendResetEmailOptions {
  to: string;
  fullName: string;
  resetLink: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildResetEmailContent(fullName: string, resetLink: string) {
  const safeName = escapeHtml(fullName);
  const safeLink = escapeHtml(resetLink);

  return {
    subject: 'Atur Ulang Password TaskMate AI',
    text: [
      `Halo ${fullName},`,
      '',
      'Kami menerima permintaan untuk mengatur ulang password akun TaskMate AI kamu.',
      'Gunakan tautan berikut (berlaku 30 menit, hanya satu kali pakai):',
      resetLink,
      '',
      'Jika kamu tidak meminta ini, abaikan saja email ini.',
    ].join('\n'),
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #111111; line-height: 1.6;">
        <p>Halo <strong>${safeName}</strong>,</p>
        <p>Kami menerima permintaan untuk mengatur ulang password akun TaskMate AI kamu.</p>
        <p>Silakan klik tautan berikut (berlaku 30 menit, satu kali pakai):</p>
        <p><a href="${safeLink}" style="color: #000000; font-weight: 600;">Atur Ulang Password</a></p>
        <p style="font-size: 12px; color: #555555;">Atau salin tautan ini: ${safeLink}</p>
        <p style="font-size: 12px; color: #666666;">Jika kamu tidak meminta reset password, abaikan email ini.</p>
      </div>
    `.trim(),
  };
}

/**
 * Mengirim email reset password lewat SMTP Gmail (prioritas utama jika SMTP_USER & SMTP_PASS diisi),
 * atau Resend API (jika RESEND_API_KEY diisi).
 * Saat development tanpa konfigurasi email, tautan hanya dicetak ke console lokal.
 */
export async function sendPasswordResetEmail({
  to,
  fullName,
  resetLink,
}: SendResetEmailOptions): Promise<void> {
  const env = getEnv();
  const content = buildResetEmailContent(fullName, resetLink);
  const fromAddress =
    env.MAIL_FROM.trim() ||
    (env.SMTP_USER.trim()
      ? `TaskMate AI <${env.SMTP_USER.trim()}>`
      : 'TaskMate AI <noreply@taskmate.local>');

  if (env.SMTP_USER.trim() && env.SMTP_PASS.trim()) {
    try {
      const transporter = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        auth: {
          user: env.SMTP_USER.trim(),
          pass: env.SMTP_PASS.trim(),
        },
      });

      await transporter.sendMail({
        from: fromAddress,
        to,
        subject: content.subject,
        text: content.text,
        html: content.html,
      });
      return;
    } catch (err) {
      console.error(
        '[MailerError] Gagal mengirim email melalui SMTP:',
        err instanceof Error ? err.message : 'Unknown error',
      );
      return;
    }
  }

  if (env.RESEND_API_KEY.trim()) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [to],
          subject: content.subject,
          text: content.text,
          html: content.html,
        }),
      });

      if (!res.ok) {
        console.error('[MailerError] Gagal mengirim email melalui Resend:', res.status);
      }
    } catch (err) {
      console.error(
        '[MailerError] Gagal menghubungi Resend:',
        err instanceof Error ? err.message : 'Unknown error',
      );
    }
    return;
  }

  if (env.NODE_ENV === 'development') {
    console.log(`[DevMailer] Tautan reset password untuk ${to}: ${resetLink}`);
  }
}
