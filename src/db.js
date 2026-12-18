'use strict';

const { Pool, types } = require('pg');
const config = require('./config');

// Restituisce DATE come stringa 'YYYY-MM-DD' (niente conversioni di fuso)
types.setTypeParser(1082, (v) => v);

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tables (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  seats       INTEGER NOT NULL CHECK (seats > 0),
  area        TEXT,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reservations (
  id             SERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  phone          TEXT,
  date           DATE NOT NULL,
  time           CHAR(5) NOT NULL,          -- HH:MM
  party_size     INTEGER NOT NULL CHECK (party_size > 0),
  notes          TEXT,
  table_id       INTEGER REFERENCES tables(id) ON DELETE SET NULL,
  status         TEXT NOT NULL DEFAULT 'confermata'
                 CHECK (status IN ('confermata', 'annullata', 'arrivata', 'no_show')),
  source         TEXT NOT NULL DEFAULT 'manuale' CHECK (source IN ('whatsapp', 'manuale')),
  created_by     TEXT,                      -- nome/numero dello staff
  wa_message_id  TEXT UNIQUE,
  cancel_reason  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reservations_date_idx ON reservations(date);

-- Registro dei messaggi WhatsApp che contengono un comando (gli altri non vengono salvati)
CREATE TABLE IF NOT EXISTS inbox (
  id              SERIAL PRIMARY KEY,
  wa_message_id   TEXT NOT NULL UNIQUE,
  group_id        TEXT,
  sender          TEXT NOT NULL,
  sender_name     TEXT,
  body            TEXT NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  status          TEXT NOT NULL DEFAULT 'nuovo'
                  CHECK (status IN ('nuovo', 'elaborato', 'errore', 'risolto')),
  error           TEXT,
  reservation_id  INTEGER REFERENCES reservations(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS inbox_status_idx ON inbox(status);

CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Promemoria al cliente
ALTER TABLE reservations
  ADD COLUMN IF NOT EXISTS reminder_optout      BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reminder_status      TEXT
    CHECK (reminder_status IN ('in_invio', 'inviato', 'confermato', 'disdetto', 'errore')),
  ADD COLUMN IF NOT EXISTS reminder_claim       UUID,
  ADD COLUMN IF NOT EXISTS reminder_claimed_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reminder_attempts    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reminder_sent_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reminder_answered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reminder_message_id  TEXT,
  ADD COLUMN IF NOT EXISTS reminder_to          TEXT,
  ADD COLUMN IF NOT EXISTS reminder_error       TEXT;
CREATE INDEX IF NOT EXISTS reservations_reminder_msg_idx ON reservations(reminder_message_id);
CREATE INDEX IF NOT EXISTS reservations_reminder_to_idx ON reservations(reminder_to);

-- Personale
CREATE TABLE IF NOT EXISTS users (
  id              SERIAL PRIMARY KEY,
  username        TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('admin', 'operatore')),
  password_hash   TEXT NOT NULL,
  must_change     BOOLEAN NOT NULL DEFAULT FALSE,
  active          BOOLEAN NOT NULL DEFAULT TRUE,
  session_version INTEGER NOT NULL DEFAULT 1,
  notify          TEXT[] NOT NULL DEFAULT '{nuova,disdetta,verifica}',
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  origin      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_secrets (
  key    TEXT PRIMARY KEY,
  value  JSONB NOT NULL
);

ALTER TABLE reservations ADD COLUMN IF NOT EXISTS updated_by TEXT;
`;

async function migrate() {
  await pool.query(SCHEMA);
}

module.exports = { pool, migrate, query: (text, params) => pool.query(text, params) };
