-- 002_user_register_otp.sql: Izinkan purpose 'register' pada tabel otp_codes

ALTER TABLE otp_codes DROP CONSTRAINT IF EXISTS otp_codes_purpose_check;

ALTER TABLE otp_codes
  ADD CONSTRAINT otp_codes_purpose_check
  CHECK (purpose IN ('login', 'register', 'change_email', 'change_password'));
