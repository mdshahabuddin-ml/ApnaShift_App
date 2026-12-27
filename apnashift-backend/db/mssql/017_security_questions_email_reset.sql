-- Migration 017: self-service password reset WITHOUT OTP —
-- security questions + email reset link (dev-mode link for now).
-- Run: npm run db:migrate:mssql
--
-- Design:
--   users.email                — optional; account me baad me bhi add/edit ho sakta hai.
--   account_security_questions — registration par 2 sawal (position 0/1),
--                                answer bcrypt hash me (plain kabhi nahi).
--                                phone key hai (users/drivers dono — FK nahi, OTP table jaisa).
--   password_reset_tokens      — email link ka single-use token (sha256 hash me),
--                                30 min TTL, 5 attempts, success par used=1.
--   OTP self-service flow hata diya gaya (delivery OTP alag hai — untouched).

-- 1) users.email (drivers ke paas pehle se hai)
IF COL_LENGTH('users', 'email') IS NULL
  ALTER TABLE users ADD email NVARCHAR(120) NULL;
GO
IF OBJECT_ID('users', 'U') IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'users_email_unique' AND object_id = OBJECT_ID('users'))
  CREATE UNIQUE INDEX users_email_unique ON users (email) WHERE email IS NOT NULL;
GO

-- 2) Security questions (exactly 2 per phone, preset keys)
IF OBJECT_ID('account_security_questions', 'U') IS NULL
CREATE TABLE account_security_questions (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  phone NVARCHAR(15) NOT NULL CHECK (LEN(phone) = 10 AND phone LIKE '[6-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'),
  position INT NOT NULL CHECK (position IN (0, 1)),
  question_key NVARCHAR(50) NOT NULL,
  answer_hash NVARCHAR(MAX) NOT NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT uq_asq_phone_position UNIQUE (phone, position),
  CONSTRAINT uq_asq_phone_question UNIQUE (phone, question_key)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_asq_phone' AND object_id = OBJECT_ID('account_security_questions'))
  CREATE INDEX idx_asq_phone ON account_security_questions (phone);
GO

-- 3) Email reset tokens (single-use link)
IF OBJECT_ID('password_reset_tokens', 'U') IS NULL
CREATE TABLE password_reset_tokens (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  phone NVARCHAR(15) NOT NULL CHECK (LEN(phone) = 10 AND phone LIKE '[6-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'),
  token_hash NVARCHAR(64) NOT NULL,
  expires_at DATETIME2 NOT NULL,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  used BIT NOT NULL DEFAULT 0,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_prt_phone_created' AND object_id = OBJECT_ID('password_reset_tokens'))
  CREATE INDEX idx_prt_phone_created ON password_reset_tokens (phone, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_prt_expires' AND object_id = OBJECT_ID('password_reset_tokens'))
  CREATE INDEX idx_prt_expires ON password_reset_tokens (expires_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_prt_token' AND object_id = OBJECT_ID('password_reset_tokens'))
  CREATE UNIQUE INDEX idx_prt_token ON password_reset_tokens (token_hash);
GO
