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

export type OtpPurpose = 'login' | 'change_email' | 'change_password';

export interface SendOtpEmailOptions {
  to: string;
  fullName: string;
  code: string;
  purpose: OtpPurpose;
}

function getOtpPurposeCopy(purpose: OtpPurpose) {
  if (purpose === 'change_email') {
    return {
      subject: 'Kode OTP Verifikasi Perubahan Email — LAYAR',
      heading: 'Verifikasi Email Baru',
      description: 'Masukkan kode OTP berikut untuk mengonfirmasi perubahan alamat email akun kamu.',
    };
  }
  if (purpose === 'change_password') {
    return {
      subject: 'Kode OTP Verifikasi Ganti Password — LAYAR',
      heading: 'Konfirmasi Ganti Password',
      description: 'Masukkan kode OTP berikut untuk menyelesaikan perubahan password akun kamu.',
    };
  }
  return {
    subject: 'Kode OTP Masuk Akun — LAYAR',
    heading: 'Verifikasi Masuk',
    description: 'Masukkan kode OTP berikut untuk masuk ke akun LAYAR kamu.',
  };
}

/**
 * Mengirim kode OTP 6 digit lewat SMTP / Resend.
 * Saat development tanpa konfigurasi email, kode OTP dicetak ke console server.
 */
export async function sendOtpEmail({
  to,
  fullName,
  code,
  purpose,
}: SendOtpEmailOptions): Promise<{ delivered: boolean; channel: 'smtp' | 'resend' | 'console' }> {
  const env = getEnv();
  const copy = getOtpPurposeCopy(purpose);
  const safeName = escapeHtml(fullName);
  const safeCode = escapeHtml(code);
  const fromAddress =
    env.MAIL_FROM.trim() ||
    (env.SMTP_USER.trim()
      ? `FX Developer <${env.SMTP_USER.trim()}>`
      : 'FX Developer <noreply@fxdeveloper.local>');

  const text = [
    `Halo ${fullName},`,
    '',
    copy.description,
    '',
    `Kode OTP kamu: ${code}`,
    '',
    'Kode ini berlaku selama 10 menit dan jangan bagikan kepada siapa pun.',
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #111111; line-height: 1.6; max-width: 480px;">
      <h2 style="margin: 0 0 12px 0; font-size: 20px;">${escapeHtml(copy.heading)}</h2>
      <p>Halo <strong>${safeName}</strong>,</p>
      <p>${escapeHtml(copy.description)}</p>
      <div style="margin: 20px 0; padding: 16px; border-radius: 12px; background: #121217; color: #FFFFFF; text-align: center; letter-spacing: 8px; font-size: 28px; font-weight: 700;">
        ${safeCode}
      </div>
      <p style="font-size: 12px; color: #666666;">Kode berlaku 10 menit. Jangan bagikan kode ini kepada siapa pun.</p>
    </div>
  `.trim();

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
        subject: copy.subject,
        text,
        html,
      });
      return { delivered: true, channel: 'smtp' };
    } catch (err) {
      console.error(
        '[MailerError] Gagal mengirim OTP melalui SMTP:',
        err instanceof Error ? err.message : 'Unknown error',
      );
      return { delivered: false, channel: 'smtp' };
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
          subject: copy.subject,
          text,
          html,
        }),
      });

      if (!res.ok) {
        console.error('[MailerError] Gagal mengirim OTP melalui Resend:', res.status);
        return { delivered: false, channel: 'resend' };
      }
      return { delivered: true, channel: 'resend' };
    } catch (err) {
      console.error(
        '[MailerError] Gagal menghubungi Resend untuk OTP:',
        err instanceof Error ? err.message : 'Unknown error',
      );
      return { delivered: false, channel: 'resend' };
    }
  }

  console.log(`[DevOtpMailer] OTP (${purpose}) untuk ${to}: ${code}`);
  return { delivered: true, channel: 'console' };
}
