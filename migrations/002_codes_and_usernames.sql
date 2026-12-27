-- Customers sign in with a code sent to their mobile number or email address, without a password.
-- A phone is trusted only when phone_verified_at is set. The email of a customer is always confirmed by a code.
ALTER TABLE users
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN password_hash DROP NOT NULL,
  ADD COLUMN phone_verified_at timestamptz,
  ADD COLUMN username citext UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,29}$'),
  ADD CONSTRAINT users_verified_phone_check CHECK (phone_verified_at IS NULL OR phone IS NOT NULL),
  ADD CONSTRAINT users_reachable_check CHECK (email IS NOT NULL OR phone_verified_at IS NOT NULL),
  ADD CONSTRAINT users_staff_password_check CHECK (role = 'customer' OR (password_hash IS NOT NULL AND email IS NOT NULL));
CREATE UNIQUE INDEX users_verified_phone_idx ON users (phone) WHERE phone_verified_at IS NOT NULL;

DROP INDEX users_search_idx;
CREATE INDEX users_search_idx ON users USING gin
  ((name || ' ' || coalesce(email::text,'') || ' ' || coalesce(phone,'')) gin_trgm_ops);

ALTER TABLE verifications
  ALTER COLUMN email DROP NOT NULL,
  ADD COLUMN phone text,
  DROP CONSTRAINT verifications_purpose_check,
  ADD CONSTRAINT verifications_purpose_check CHECK (purpose IN ('signup','reset_password','login','contact')),
  ADD CONSTRAINT verifications_contact_check CHECK ((email IS NULL) <> (phone IS NULL));

-- Empty when a customer has no email address.
ALTER TABLE orders ALTER COLUMN email SET DEFAULT '';
