-- Migration 030: self-service password reset WITHOUT OTP —
-- security questions + email reset link (dev-mode link for now).
-- Run: npm run db:migrate
--
-- Same objects as db/mssql/017_security_questions_email_reset.sql.

-- users.email (optional; unique where present)
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT
  UNIQUE CHECK (email IS NULL OR (char_length(email) <= 120 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'));

-- Exactly 2 preset questions per phone; answers bcrypt-hashed.
CREATE TABLE IF NOT EXISTS account_security_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone VARCHAR(15) NOT NULL CHECK (phone ~ '^[6-9][0-9]{9}$'),
  position INTEGER NOT NULL CHECK (position IN (0, 1)),
  question_key VARCHAR(50) NOT NULL,
  answer_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (phone, position),
  UNIQUE (phone, question_key)
);
CREATE INDEX IF NOT EXISTS idx_asq_phone ON account_security_questions (phone);

-- Single-use email reset tokens (sha256 hex of token; plain never stored).
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone VARCHAR(15) NOT NULL CHECK (phone ~ '^[6-9][0-9]{9}$'),
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_prt_phone_created ON password_reset_tokens (phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prt_expires ON password_reset_tokens (expires_at);
