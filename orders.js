import { createHash } from 'node:crypto';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { AppError, forbidden, notFound } from '../lib/errors.js';
import { point } from '../lib/validate.js';
import { travelSeconds } from '../lib/geo.js';
import * as locations from './locations.js';
import { publish } from './realtime.js';
import { enqueueDispatch } from './queue.js';
import { lockOrder, releaseSlot } from './dispatch.js';

export const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

// Who may move an order INTO each status.
const ACTORS = {
  ACCEPTED: ['restaurant'],
  READY: ['restaurant'],
  PICKED_UP: ['rider'],
  DELIVERED: ['rider'],
  CANCELLED: ['customer', 'restaurant'],
};

const item = z.object({
  name: z.string().min(1).max(100).default('item'),
  qty: z.number().int().positive().max(50).default(1),
  price: z.number().nonnegative().max(100000).default(100),
});

export const createSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(item).min(1).max(50).default([{ name: 'item', qty: 1, price: 100 }]),
  delivery_location: point.optional(),
});

export const serialize = (o) => ({
  id: o.id,
  status: o.status,
  total: Number(o.total),
  payment_status: o.payment_status,
  customer_id: o.customer_id,
  restaurant_id: o.restaurant_id,
  rider_id: o.rider_id,
  items: o.items,
  delivery_location: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at,
});

export async function createOrder(customerId, key, body) {
  if (!key || key.length > 200) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 200 chars)');
  }
  const data = createSchema.parse(body);
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const restaurant = (await query(
    "SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'", [data.restaurant_id])).rows[0];
  if (!restaurant) throw notFound('Restaurant');
  const customer = (await query('SELECT lat,lng FROM users WHERE id=$1', [customerId])).rows[0];
  // Falls back to the customer's saved location, then to the restaurant's.
  const drop = data.delivery_location || (customer?.lat != null ? customer : restaurant);
  const total = data.items.reduce((s, i) => s + Math.round(i.price * 100) * i.qty, 0) / 100;

  return tx(async (c) => {
    // A concurrent request with the same key waits here until the first one commits.
    const inserted = await c.query(
      `INSERT INTO orders(customer_id,restaurant_id,items,total,drop_lat,drop_lng,idempotency_key,request_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (customer_id,idempotency_key) DO NOTHING RETURNING *`,
      [customerId, data.restaurant_id, JSON.stringify(data.items), total, drop.lat, drop.lng, key, hash]);
    if (inserted.rows[0]) {
      await c.query("INSERT INTO order_events(order_id,type) VALUES($1,'PLACED')", [inserted.rows[0].id]);
      return { order: serialize(inserted.rows[0]), created: true };
    }
    const existing = (await c.query(
      'SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [customerId, key])).rows[0];
    if (existing.request_hash !== hash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was used with a different body');
    }
    return { order: serialize(existing), created: false };
  });
}

const canSee = (user, o) =>
  user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id);

export async function getOrder(user, id) {
  const o = (await query('SELECT * FROM orders WHERE id=$1', [id])).rows[0];
  if (!o) throw notFound('Order');
  if (!canSee(user, o)) throw forbidden();
  return o;
}

export async function setStatus(user, id, next) {
  const result = await tx(async (c) => {
    const o = await lockOrder(c, id);
    if (!o) throw notFound('Order');
    if (!canSee(user, o)) throw forbidden();
    if (!TRANSITIONS[o.status].includes(next)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${next}`);
    }
    if (user.role !== 'admin' && !ACTORS[next].includes(user.role)) throw forbidden();
    // Once food is ready only an admin may cancel.
    if (next === 'CANCELLED' && user.role !== 'admin' && o.status === 'READY') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'The food is ready, contact support to cancel');
    }
    if (next === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Order can be accepted only after payment succeeds');
    }
    if (next === 'PICKED_UP' && !o.rider_id) {
      throw new AppError(409, 'NO_RIDER', 'No rider has accepted this order');
    }

    let freedRider = null;
    if (next === 'CANCELLED') {
      const pending = await c.query(
        "UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING' RETURNING rider_id", [id]);
      freedRider = pending.rows[0]?.rider_id || o.rider_id;
    } else if (next === 'DELIVERED') {
      freedRider = o.rider_id;
    }
    if (freedRider) await releaseSlot(c, freedRider);

    const { rows } = await c.query('UPDATE orders SET status=$2 WHERE id=$1 RETURNING *', [id, next]);
    await c.query('INSERT INTO order_events(order_id,type) VALUES($1,$2)', [id, next]);
    return rows[0];
  });

  if (result.rider_id && ['DELIVERED', 'CANCELLED'].includes(next)) {
    await locations.untrackOrder(result.rider_id, id);
  }
  await publish(id, { type: 'status', status: next, eta_seconds: await eta(result) });
  if (next === 'READY') await enqueueDispatch(id);
  return serialize(result);
}

const KITCHEN_SECONDS = { PLACED: 900, ACCEPTED: 600 };

/** Seconds until delivery, or null when the order is cancelled. */
export async function eta(order, riderPos) {
  if (order.status === 'CANCELLED') return null;
  if (order.status === 'DELIVERED') return 0;
  const r = (await query('SELECT lat,lng FROM users WHERE id=$1', [order.restaurant_id])).rows[0];
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const rider = riderPos || (order.rider_id ? await locations.lastLocation(order.rider_id) : null);
  if (order.status === 'PICKED_UP') return travelSeconds(rider || r, drop);
  const kitchen = KITCHEN_SECONDS[order.status] || 0;
  const toRestaurant = rider ? travelSeconds(rider, r) : 300;
  return Math.max(kitchen, toRestaurant) + travelSeconds(r, drop);
}
