import { redis } from '../redis.js';
import { config } from '../config.js';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';

// Pings only write to Redis, never to Postgres. This is what lets writes scale.
export async function ping(riderId, { lat, lng }) {
  await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
}

export async function lastLocation(riderId) {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lat: Number(pos[1]), lng: Number(pos[0]) } : null;
}

export async function nearestOnline({ lat, lng }, radiusKm = config.dispatchRadiusKm) {
  const rows = await redis.geosearch(
    GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 500, 'WITHDIST',
  );
  if (!rows.length) return [];
  const seen = await redis.zmscore(SEEN, ...rows.map((r) => r[0]));
  const cutoff = Date.now() - config.riderStaleMs;
  return rows
    .map(([id, km], i) => ({ id, km: Number(km), seen: Number(seen[i]) }))
    .filter((r) => r.seen >= cutoff);
}

export async function removeStale() {
  // Lua keeps this atomic with respect to a ping arriving at the same moment.
  await redis.eval(
    `local ids = redis.call('ZRANGEBYSCORE', KEYS[2], 0, ARGV[1], 'LIMIT', 0, 1000)
     for _, id in ipairs(ids) do
       redis.call('ZREM', KEYS[1], id)
       redis.call('ZREM', KEYS[2], id)
     end`,
    2, GEO, SEEN, Date.now() - config.riderStaleMs,
  );
}

export const trackOrder = (riderId, orderId) => redis.sadd(`rider:${riderId}:orders`, orderId);
export const untrackOrder = (riderId, orderId) => redis.srem(`rider:${riderId}:orders`, orderId);
export const trackedOrders = (riderId) => redis.smembers(`rider:${riderId}:orders`);
