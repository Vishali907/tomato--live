import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
pool.on('error', (e) => console.error('postgres pool error', e.message));

export const query = (text, params) => pool.query(text, params);

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// The constraints below are the last line of defence against dispatch bugs.
const schema = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE,
  password_hash text,
  name text NOT NULL,
  lat double precision,
  lng double precision,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  load int NOT NULL DEFAULT 0 CHECK (load >= 0),
  CONSTRAINT within_capacity CHECK (load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING',
  items jsonb NOT NULL,
  total numeric(12,2) NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_ready ON orders (created_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate() {
  // Advisory lock so that two instances starting together do not race.
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727274)');
    await c.query(schema);
  });
}
