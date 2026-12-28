import nodemailer from 'nodemailer';
import { getEnv } from '../config/env.js';
import { INFORMATION_APP } from '../config/information-app.js';
import {
  FX_MOVIE_LOGO_BASE64,
  FX_MOVIE_LOGO_CID,
  FX_MOVIE_LOGO_FILENAME,
} from './emailLogo.js';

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

export type OtpPurpose = 'login' | 'register' | 'change_email' | 'change_password';

export interface SendOtpEmailOptions {
  to: string;
  fullName: string;
  code: string;
  purpose: OtpPurpose;
}

function extractEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const angleMatch = trimmed.match(/<([^>]+)>/);
  if (angleMatch?.[1]) return angleMatch[1].trim();
  return trimmed.includes('@') ? trimmed : '';
}

function getFxMovieFromAddress(
  env: ReturnType<typeof getEnv>,
  channel: 'smtp' | 'resend',
): string {
  const brandName = INFORMATION_APP.appName || 'FX Movie';
  const smtpEmail = extractEmailAddress(env.SMTP_USER);
  const mailFromEmail = extractEmailAddress(env.MAIL_FROM);
  const address =
    channel === 'smtp'
      ? smtpEmail || mailFromEmail || 'noreply@fxdeveloper.local'
      : mailFromEmail || smtpEmail || 'noreply@fxdeveloper.local';
  return `${brandName} <${address}>`;
}

function getOtpPurposeCopy(purpose: OtpPurpose) {
  const appName = INFORMATION_APP.appName || 'FX Movie';
  if (purpose === 'register') {
    return {
      badge: 'VERIFIKASI AKUN BARU',
      subject: `Kode OTP Verifikasi Akun Baru — ${appName}`,
      heading: 'Verifikasi Email Kamu',
      description: `Masukkan kode OTP berikut untuk memverifikasi email dan mengaktifkan akun ${appName} barumu.`,
    };
  }
  if (purpose === 'change_email') {
    return {
      badge: 'PERUBAHAN EMAIL',
      subject: `Kode OTP Perubahan Email — ${appName}`,
      heading: 'Verifikasi Email Baru',
      description: `Masukkan kode OTP berikut untuk mengonfirmasi perubahan alamat email akun ${appName} kamu.`,
    };
  }
  if (purpose === 'change_password') {
    return {
      badge: 'KEAMANAN PASSWORD',
      subject: `Kode OTP Ganti Password — ${appName}`,
      heading: 'Konfirmasi Ganti Password',
      description: `Masukkan kode OTP berikut untuk menyelesaikan perubahan password akun ${appName} kamu.`,
    };
  }
  return {
    badge: 'VERIFIKASI MASUK',
    subject: `Kode OTP Masuk Akun — ${appName}`,
    heading: 'Kode Verifikasi Masuk',
    description: `Masukkan kode OTP berikut untuk masuk ke akun ${appName} kamu dan mulai menonton.`,
  };
}

function buildFxMovieOtpHtml(params: {
  fullName: string;
  code: string;
  badge: string;
  heading: string;
  description: string;
}): string {
  const appName = escapeHtml(INFORMATION_APP.appName || 'FX Movie');
  const developer = escapeHtml(INFORMATION_APP.developer || 'FX Developer');
  const safeName = escapeHtml(params.fullName || 'Penonton');
  const safeCode = escapeHtml(params.code);
  const safeBadge = escapeHtml(params.badge);
  const safeHeading = escapeHtml(params.heading);
  const safeDescription = escapeHtml(params.description);
  const year = new Date().getFullYear();

  const digits = params.code.trim().split('');
  const otpCellsHtml =
    digits.length === 6
      ? digits
          .map(
            (digit) => `
              <td align="center" style="padding: 0 3px;">
                <div style="width: 38px; height: 48px; line-height: 48px; background-color: #1e1e26; border: 1px solid #32323e; border-bottom: 3px solid #e50914; border-radius: 10px; font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 23px; font-weight: 800; color: #ffffff; text-align: center;">
                  ${escapeHtml(digit)}
                </div>
              </td>
            `.trim(),
          )
          .join('')
      : `
          <td align="center">
            <div style="padding: 14px 28px; background-color: #1e1e26; border: 1px solid #32323e; border-bottom: 3px solid #e50914; border-radius: 10px; font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 28px; font-weight: 800; letter-spacing: 8px; color: #ffffff;">
              ${safeCode}
            </div>
          </td>
        `.trim();

  return `
<!DOCTYPE html>
<html lang="id">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="dark" />
    <meta name="supported-color-schemes" content="dark" />
    <title>${safeHeading} — ${appName}</title>
  </head>
  <body style="margin: 0; padding: 0; background-color: #0a0a0c; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f5f5f7; -webkit-font-smoothing: antialiased;">
    <!-- Preheader tersembunyi -->
    <div style="display: none; max-height: 0; overflow: hidden; opacity: 0; mso-hide: all;">
      Kode OTP ${appName} kamu: ${safeCode} (berlaku 10 menit).
    </div>

    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #0a0a0c; padding: 36px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width: 520px; background-color: #141418; border: 1px solid #26262f; border-radius: 16px; overflow: hidden; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);">
            <!-- Garis aksen merah Netflix/FX Movie -->
            <tr>
              <td style="height: 4px; background-color: #e50914; font-size: 0; line-height: 0;">&nbsp;</td>
            </tr>

            <!-- Header Logo FX Movie -->
            <tr>
              <td style="padding: 24px 24px 18px 24px; border-bottom: 1px solid #22222b;">
                <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td valign="middle" style="padding-right: 12px;">
                      <img src="cid:${FX_MOVIE_LOGO_CID}" width="42" height="42" alt="${appName}" style="display: block; width: 42px; height: 42px; border-radius: 10px; border: 1px solid #2a2a35;" />
                    </td>
                    <td valign="middle">
                      <div style="font-size: 20px; font-weight: 900; letter-spacing: 0.8px; color: #ffffff; line-height: 1.15;">
                        <span style="color: #e50914;">FX</span> MOVIE
                      </div>
                      <div style="font-size: 10px; font-weight: 600; letter-spacing: 1.6px; color: #8c8c9e; text-transform: uppercase; margin-top: 2px;">
                        BY ${developer}
                      </div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>

            <!-- Konten Utama -->
            <tr>
              <td style="padding: 28px 24px;">
                <div style="display: inline-block; padding: 4px 10px; background-color: rgba(229, 9, 20, 0.16); border: 1px solid rgba(229, 9, 20, 0.45); border-radius: 999px; font-size: 10px; font-weight: 700; letter-spacing: 1.2px; color: #ff5c65; margin-bottom: 14px;">
                  ${safeBadge}
                </div>

                <h1 style="margin: 0 0 10px 0; font-size: 24px; font-weight: 800; color: #ffffff; line-height: 1.25;">
                  ${safeHeading}
                </h1>

                <p style="margin: 0 0 14px 0; font-size: 15px; line-height: 1.6; color: #d1d1db;">
                  Halo <strong style="color: #ffffff;">${safeName}</strong>,
                </p>

                <p style="margin: 0 0 24px 0; font-size: 14px; line-height: 1.6; color: #a7a7b7;">
                  ${safeDescription}
                </p>

                <!-- Kotak 6 digit OTP -->
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 0 0 18px 0;">
                  <tr>
                    <td align="center" style="padding: 18px 6px; background-color: #0e0e12; border: 1px solid #24242e; border-radius: 14px;">
                      <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                        <tr>
                          ${otpCellsHtml}
                        </tr>
                      </table>
                      <div style="margin-top: 12px; font-size: 12px; color: #8c8c9e;">
                        Kode OTP berlaku selama <strong style="color: #f5f5f7;">10 menit</strong>
                      </div>
                    </td>
                  </tr>
                </table>

                <!-- Peringatan keamanan -->
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top: 22px;">
                  <tr>
                    <td style="padding: 14px 16px; background-color: #191920; border-left: 3px solid #e50914; border-radius: 8px;">
                      <p style="margin: 0; font-size: 12px; line-height: 1.55; color: #a7a7b7;">
                        <strong style="color: #ffffff;">Keamanan Akun:</strong> Jangan bagikan kode ini kepada siapa pun. Tim ${appName} tidak pernah meminta kode OTP melalui pesan atau telepon.
                      </p>
                    </td>
                  </tr>
                </table>

                <p style="margin: 22px 0 0 0; font-size: 12px; line-height: 1.55; color: #717182;">
                  Jika kamu tidak merasa melakukan permintaan ini, abaikan saja email ini. Akun kamu tetap aman.
                </p>
              </td>
            </tr>

            <!-- Footer -->
            <tr>
              <td style="padding: 18px 24px; background-color: #101014; border-top: 1px solid #22222b; text-align: center;">
                <p style="margin: 0 0 4px 0; font-size: 12px; font-weight: 600; color: #8c8c9e;">
                  &copy; ${year} ${appName} &middot; ${developer}
                </p>
                <p style="margin: 0; font-size: 11px; color: #5b5b6b;">
                  Email ini dikirim otomatis untuk keamanan akun kamu.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
  `.trim();
}

/**
 * Mengirim kode OTP 6 digit lewat SMTP / Resend dengan template & logo FX Movie.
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
  const appName = INFORMATION_APP.appName || 'FX Movie';

  const text = [
    `${appName} — ${copy.heading}`,
    '',
    `Halo ${fullName},`,
    '',
    copy.description,
    '',
    `Kode OTP kamu: ${code}`,
    '',
    'Kode ini berlaku selama 10 menit. Jangan bagikan kode ini kepada siapa pun.',
    '',
    'Jika kamu tidak merasa melakukan permintaan ini, abaikan email ini.',
    `— Tim ${appName} (${INFORMATION_APP.developer || 'FX Developer'})`,
  ].join('\n');

  const html = buildFxMovieOtpHtml({
    fullName,
    code,
    badge: copy.badge,
    heading: copy.heading,
    description: copy.description,
  });

  if (env.SMTP_USER.trim() && env.SMTP_PASS.trim()) {
    try {
      const fromAddress = getFxMovieFromAddress(env, 'smtp');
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
        attachments: [
          {
            filename: FX_MOVIE_LOGO_FILENAME,
            content: Buffer.from(FX_MOVIE_LOGO_BASE64, 'base64'),
            contentType: 'image/png',
            cid: FX_MOVIE_LOGO_CID,
            contentDisposition: 'inline',
          },
        ],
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
      const fromAddress = getFxMovieFromAddress(env, 'resend');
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
          attachments: [
            {
              filename: FX_MOVIE_LOGO_FILENAME,
              content: FX_MOVIE_LOGO_BASE64,
              content_type: 'image/png',
              content_id: FX_MOVIE_LOGO_CID,
            },
          ],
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
