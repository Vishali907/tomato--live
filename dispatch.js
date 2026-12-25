import { query, tx } from '../db.js';
import { config } from '../config.js';
import { AppError, notFound } from '../lib/errors.js';
import { distanceKm } from '../lib/geo.js';
import * as locations from './locations.js';
import { publish } from './realtime.js';
import { enqueueDispatch, enqueueExpiry } from './queue.js';

// Lock order everywhere is: order row -> offer row -> rider row. This avoids deadlocks.
export const lockOrder = async (c, id) =>
  (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id])).rows[0];

export const releaseSlot = (c, riderId) =>
  c.query('UPDATE users SET load = load - 1 WHERE id=$1 AND load > 0', [riderId]);

async function candidates(order) {
  const restaurant = (await query('SELECT lat,lng FROM users WHERE id=$1', [order.restaurant_id])).rows[0];
  const near = await locations.nearestOnline(restaurant);
  if (!near.length) return [];
  // Skip full riders and riders who recently let this order time out.
  const free = await query(
    `SELECT id FROM users u WHERE id = ANY($1) AND role='rider' AND load < capacity
       AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.order_id=$2 AND o.rider_id=u.id
                       AND o.created_at > now() - interval '2 minutes')`,
    [near.map((r) => r.id), order.id],
  );
  const ok = new Set(free.rows.map((r) => r.id));
  const list = near.filter((r) => ok.has(r.id)); // already sorted nearest first
  if (!list.length) return list;

  // Batching: prefer a rider already collecting from this restaurant for a nearby drop,
  // as long as they are at most 500 m farther than the nearest free rider.
  const batch = await query(
    `SELECT rider_id, drop_lat AS lat, drop_lng AS lng FROM orders
     WHERE restaurant_id=$1 AND status='READY' AND rider_id = ANY($2)`,
    [order.restaurant_id, list.map((r) => r.id)],
  );
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const batchable = new Set(batch.rows.filter((b) => distanceKm(b, drop) <= 1.5).map((b) => b.rider_id));
  const preferred = list.find((r) => batchable.has(r.id) && r.km <= list[0].km + 0.5);
  return preferred ? [preferred, ...list.filter((r) => r !== preferred)] : list;
}

/** Offer a READY order to one rider. Safe to run any number of times in parallel. */
export async function dispatch({ orderId }) {
  const order = (await query('SELECT * FROM orders WHERE id=$1', [orderId])).rows[0];
  if (!order || order.status !== 'READY' || order.rider_id) return null;

  for (const rider of await candidates(order)) {
    const result = await tx(async (c) => {
      const o = await lockOrder(c, orderId);
      if (!o || o.status !== 'READY' || o.rider_id) return { stop: true };
      const live = await c.query("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId]);
      if (live.rowCount) return { stop: true };
      // Atomic check-and-reserve: a full rider updates zero rows.
      const reserved = await c.query(
        'UPDATE users SET load = load + 1 WHERE id=$1 AND load < capacity', [rider.id]);
      if (!reserved.rowCount) return {};
      const { rows } = await c.query(
        `INSERT INTO offers(order_id,rider_id,expires_at)
         VALUES($1,$2, now() + $3 * interval '1 millisecond') RETURNING id`,
        [orderId, rider.id, config.offerTimeoutMs]);
      return { offerId: rows[0].id };
    });
    if (result.stop) return null;
    if (result.offerId) {
      await enqueueExpiry(result.offerId, config.offerTimeoutMs);
      return result.offerId;
    }
  }
  return null; // nobody free: the sweeper retries
}

export async function expireOffer({ offerId }) {
  const found = (await query('SELECT order_id FROM offers WHERE id=$1', [offerId])).rows[0];
  if (!found) return;
  const expired = await tx(async (c) => {
    await lockOrder(c, found.order_id);
    const { rows } = await c.query(
      `UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' AND expires_at <= now()
       RETURNING rider_id`, [offerId]);
    if (!rows[0]) return false;
    await releaseSlot(c, rows[0].rider_id);
    return true;
  });
  if (expired) await enqueueDispatch(found.order_id);
}

export async function acceptOffer(riderId, offerId) {
  const found = (await query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId])).rows[0];
  if (!found) throw notFound('Offer');
  const orderId = found.order_id;

  const outcome = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    const offer = (await c.query(
      'SELECT *, expires_at <= now() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];
    if (offer.status === 'ACCEPTED') return { order, repeat: true };
    if (offer.status !== 'PENDING') return { error: offer.status };
    if (offer.late) {
      await c.query("UPDATE offers SET status='EXPIRED' WHERE id=$1", [offerId]);
      await releaseSlot(c, riderId);
      return { error: 'EXPIRED', requeue: true };
    }
    if (order.status !== 'READY' || order.rider_id) return { error: 'CANCELLED' };
    await c.query("UPDATE offers SET status='ACCEPTED' WHERE id=$1", [offerId]);
    const updated = await c.query(
      'UPDATE orders SET rider_id=$2 WHERE id=$1 AND rider_id IS NULL RETURNING *', [orderId, riderId]);
    await c.query("INSERT INTO order_events(order_id,type) VALUES($1,'RIDER_ASSIGNED')", [orderId]);
    return { order: updated.rows[0] };
  });

  if (outcome.error) {
    if (outcome.requeue) await enqueueDispatch(orderId);
    throw outcome.error === 'EXPIRED'
      ? new AppError(410, 'OFFER_EXPIRED', 'This offer timed out')
      : new AppError(409, 'OFFER_UNAVAILABLE', 'This offer is no longer available');
  }
  if (!outcome.repeat) {
    await locations.trackOrder(riderId, orderId);
    await publish(orderId, { type: 'rider_assigned', rider_id: riderId, status: 'READY' });
  }
  return { order_id: orderId, rider_id: riderId, status: outcome.order.status };
}

/** Safety net: recovers lost jobs, expires overdue offers, retries unassigned orders. */
export async function sweep() {
  await locations.removeStale();
  const overdue = await query("SELECT id FROM offers WHERE status='PENDING' AND expires_at <= now() LIMIT 200");
  for (const o of overdue.rows) await expireOffer({ offerId: o.id });
  const waiting = await query(
    `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
     ORDER BY created_at LIMIT 200`);
  for (const o of waiting.rows) await dispatch({ orderId: o.id });
}

export function startSweeper() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await sweep(); } catch (e) { console.error('sweep failed', e.message); }
    running = false;
  }, config.sweepMs);
  return () => clearInterval(timer);
}
