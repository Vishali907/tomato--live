import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { tx } from '../db.js';
import { config } from '../config.js';
import { AppError, notFound } from '../lib/errors.js';
import { publish } from './realtime.js';
import { lockOrder } from './dispatch.js';

const TOLERANCE_SECONDS = 300;

export function verifySignature(header, rawBody) {
  const bad = () => new AppError(401, 'INVALID_SIGNATURE', 'Signature check failed');
  const match = /^t=(\d+),\s*v1=([a-f0-9]{64})$/i.exec(header || '');
  if (!match || !rawBody) throw bad();
  const [, t, v1] = match;
  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(v1, 'hex'))) throw bad();
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Timestamp is outside the allowed window');
  }
}

const schema = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.uuid(), amount: z.number() }),
});

export async function handleWebhook(body) {
  const event = schema.parse(body);
  if (event.type !== 'payment.succeeded') return { received: true, ignored: true };
  const { order_id: orderId, amount } = event.data;

  const changed = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    if (!order) throw notFound('Order');
    // The primary key makes replays impossible, even when they arrive in parallel.
    const fresh = await c.query(
      'INSERT INTO payment_events(id,order_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [event.id, orderId]);
    if (!fresh.rowCount) throw new AppError(409, 'DUPLICATE_EVENT', 'This event was already processed');
    if (Math.round(amount * 100) !== Math.round(Number(order.total) * 100)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    }
    if (order.status === 'CANCELLED') throw new AppError(409, 'ORDER_CANCELLED', 'Order is cancelled');
    if (order.payment_status === 'PAID') return false;
    await c.query("UPDATE orders SET payment_status='PAID' WHERE id=$1", [orderId]);
    await c.query("INSERT INTO order_events(order_id,type) VALUES($1,'PAID')", [orderId]);
    return true;
  });
  if (changed) await publish(orderId, { type: 'payment', payment_status: 'PAID' });
  return { received: true };
}
