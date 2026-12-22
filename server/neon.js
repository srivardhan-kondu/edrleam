import { neon } from "@neondatabase/serverless";

/**
 * Neon (serverless Postgres) connection used by the Courses / Masterclass module.
 * The rest of the app stays on MongoDB. Courses are disabled (503) if NEON_DATABASE_URL is unset,
 * so the existing operations app keeps working without it.
 */
const NEON_URL = process.env.NEON_DATABASE_URL;

export const sql = NEON_URL ? neon(NEON_URL) : null;

export function isNeonConfigured() {
  return Boolean(sql);
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS masterclasses (
    id               SERIAL PRIMARY KEY,
    title            TEXT        NOT NULL,
    description      TEXT        NOT NULL DEFAULT '',
    starts_at        TIMESTAMPTZ NOT NULL,
    duration_minutes INTEGER     NOT NULL DEFAULT 60 CHECK (duration_minutes BETWEEN 15 AND 600),
    price_cents      INTEGER     NOT NULL DEFAULT 200 CHECK (price_cents > 0),
    currency         CHAR(3)     NOT NULL DEFAULT 'USD',
    capacity         INTEGER     CHECK (capacity IS NULL OR capacity > 0),
    zoom_meeting_id  TEXT,
    is_active        BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS masterclass_registrations (
    id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    masterclass_id     INTEGER     NOT NULL REFERENCES masterclasses(id) ON DELETE RESTRICT,
    full_name          TEXT        NOT NULL,
    email              TEXT        NOT NULL,
    phone              TEXT        NOT NULL,
    participant_type   TEXT        NOT NULL CHECK (participant_type IN ('student', 'employee')),
    organization       TEXT        NOT NULL,
    status             TEXT        NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'paid', 'failed', 'refunded', 'duplicate')),
    amount_cents       INTEGER     NOT NULL,
    currency           CHAR(3)     NOT NULL,
    paypal_order_id    TEXT        UNIQUE,
    paypal_capture_id  TEXT        UNIQUE,
    payer_email        TEXT,
    paid_at            TIMESTAMPTZ,
    invite_status      TEXT        NOT NULL DEFAULT 'not_sent'
                       CHECK (invite_status IN ('not_sent', 'sent', 'failed', 'cancelled')),
    zoom_registrant_id TEXT,
    join_url           TEXT,
    invite_error       TEXT,
    invited_at         TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Shared joining link (free Zoom / Google Meet). Used when the Zoom API isn't set up.
  `ALTER TABLE masterclasses ADD COLUMN IF NOT EXISTS meeting_link TEXT`,
  // One paid seat per email per masterclass (abandoned/pending checkouts may repeat)
  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_paid_registration
     ON masterclass_registrations (masterclass_id, lower(email)) WHERE status = 'paid'`,
  `CREATE INDEX IF NOT EXISTS idx_registrations_class_status
     ON masterclass_registrations (masterclass_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_registrations_created
     ON masterclass_registrations (created_at DESC)`,
];

let schemaPromise = null;

/** Create tables if they don't exist. Safe to call repeatedly; runs once per process. */
export function ensureCourseSchema() {
  if (!sql) return Promise.resolve(false);
  if (!schemaPromise) {
    schemaPromise = (async () => {
      for (const statement of SCHEMA) {
        await sql.query(statement);
      }
      return true;
    })().catch((err) => {
      schemaPromise = null; // allow retry on next request
      throw err;
    });
  }
  return schemaPromise;
}
