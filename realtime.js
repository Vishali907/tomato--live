import { redis, subscriber } from '../redis.js';

// Redis pub/sub fans events out, so SSE works across several instances.
const listeners = new Map(); // orderId -> Set<fn>

subscriber.on('message', (channel, message) => {
  for (const fn of listeners.get(channel.slice(6)) || []) fn(JSON.parse(message));
});

export const publish = (orderId, event) =>
  redis.publish(`order:${orderId}`, JSON.stringify({ ...event, order_id: orderId, at: new Date().toISOString() }));

export async function subscribe(orderId, fn) {
  if (!listeners.has(orderId)) listeners.set(orderId, new Set());
  listeners.get(orderId).add(fn);
  await subscriber.subscribe(`order:${orderId}`);
  return () => {
    const set = listeners.get(orderId);
    set?.delete(fn);
    if (set && !set.size) {
      listeners.delete(orderId);
      subscriber.unsubscribe(`order:${orderId}`).catch(() => {});
    }
  };
}
