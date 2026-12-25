import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query } from './db.js';
import { config } from './config.js';
import { auth, sign } from './lib/auth.js';
import { AppError, forbidden, notFound } from './lib/errors.js';
import { point, uuid } from './lib/validate.js';
import { rateLimit } from './lib/rateLimit.js';
import * as orders from './modules/orders.js';
import * as locations from './modules/locations.js';
import { acceptOffer } from './modules/dispatch.js';
import { handleWebhook, verifySignature } from './modules/payments.js';
import { ask, delayReport } from './modules/support.js';
import { publish, subscribe } from './modules/realtime.js';

export const router = express.Router();

const credentials = z.object({ email: z.email(), password: z.string().min(8).max(72) });

router.post('/auth/register', rateLimit('register', 30), async (req, res) => {
  const body = credentials.extend({
    role: z.enum(['customer', 'restaurant', 'rider']), // admin cannot self-register
    name: z.string().min(1).max(100),
    location: point.optional(),
  }).parse(req.body);
  if (body.role === 'restaurant' && !body.location) {
    throw new AppError(400, 'VALIDATION_ERROR', 'location is required for restaurants');
  }
  const { rows } = await query(
    `INSERT INTO users(role,email,password_hash,name,lat,lng) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT (email) DO NOTHING RETURNING id, role`,
    [body.role, body.email.toLowerCase(), await bcrypt.hash(body.password, 10), body.name,
      body.location?.lat, body.location?.lng]);
  if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
  res.status(201).json({ id: rows[0].id, role: rows[0].role, token: sign(rows[0]) });
});

router.post('/auth/login', rateLimit('login', 20), async (req, res) => {
  const body = credentials.parse(req.body);
  const user = (await query('SELECT * FROM users WHERE email=$1', [body.email.toLowerCase()])).rows[0];
  if (!user || !(await bcrypt.compare(body.password, user.password_hash))) {
    throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  }
  res.json({ id: user.id, role: user.role, token: sign(user) });
});

router.get('/restaurants', async (_req, res) => {
  const { rows } = await query("SELECT id,name,lat,lng FROM users WHERE role='restaurant' LIMIT 100");
  res.json({ restaurants: rows });
});

router.post('/orders', auth('customer'), rateLimit('orders', 600), async (req, res) => {
  const { order, created } = await orders.createOrder(req.user.id, req.get('idempotency-key'), req.body);
  res.status(created ? 201 : 200).json(order);
});

router.get('/orders/:id', auth(), async (req, res) => {
  const o = await orders.getOrder(req.user, uuid(req.params.id, 'Order'));
  res.json({ ...orders.serialize(o), eta_seconds: await orders.eta(o) });
});

router.post('/orders/:id/status', auth(), async (req, res) => {
  const { status } = z.object({ status: z.enum(Object.keys(orders.TRANSITIONS)) }).parse(req.body);
  res.json(await orders.setStatus(req.user, uuid(req.params.id, 'Order'), status));
});

router.get('/orders/:id/track', auth(), async (req, res) => {
  const id = uuid(req.params.id, 'Order');
  await orders.getOrder(req.user, id);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  // Subscribe first, then send the snapshot, so no update falls in between.
  const unsubscribe = await subscribe(id, send);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  const close = () => { clearInterval(heartbeat); unsubscribe(); };
  if (res.destroyed) return close();
  res.on('close', close);
  const o = await orders.getOrder(req.user, id);
  send({
    type: 'snapshot', order_id: id, status: o.status,
    location: o.rider_id ? await locations.lastLocation(o.rider_id) : null,
    eta_seconds: await orders.eta(o),
  });
});

const self = (req) => {
  const id = uuid(req.params.id, 'Rider');
  if (req.user.id !== id) throw forbidden();
  return id;
};

router.post('/riders/:id/location', auth('rider'), async (req, res) => {
  const riderId = self(req);
  const pos = point.parse(req.body);
  await locations.ping(riderId, pos);
  const active = await locations.trackedOrders(riderId);
  if (active.length) {
    const { rows } = await query('SELECT * FROM orders WHERE id = ANY($1) AND rider_id=$2', [active, riderId]);
    for (const o of rows) {
      await publish(o.id, { type: 'location', status: o.status, location: pos, eta_seconds: await orders.eta(o, pos) });
    }
  }
  res.json({ ok: true });
});

router.get('/riders/:id/offers', auth('rider'), async (req, res) => {
  const { rows } = await query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [self(req)]);
  res.json({ offers: rows });
});

router.post('/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  res.json(await acceptOffer(self(req), uuid(req.params.offerId, 'Offer')));
});

router.post('/payments/webhook', async (req, res) => {
  verifySignature(req.get('x-signature'), req.rawBody);
  res.json(await handleWebhook(req.body));
});

router.post('/support/ask', auth('customer', 'admin'), rateLimit('support', 30), async (req, res) => {
  const body = z.object({
    order_id: z.uuid().optional(),
    question: z.string().min(1).max(500),
  }).parse(req.body);
  res.json(await ask(req.user, body));
});

router.get('/ops/delays', auth('admin'), async (_req, res) => res.json(await delayReport()));

router.post('/eval/actors', async (req, res) => {
  if (!config.enableEval) throw notFound('Route');
  const count = z.number().int().min(0).max(1000).default(0);
  const body = z.object({
    riders: count, restaurants: count, customers: count,
    near: point,
    rider_capacity: z.number().int().min(1).max(10).default(2),
  }).parse(req.body);
  // Spread actors within a few hundred metres of the requested point.
  const jitter = (v) => v + (Math.random() - 0.5) * 0.008;

  const make = async (role, n) => {
    if (!n) return [];
    const at = Array.from({ length: n }, () => ({ lat: jitter(body.near.lat), lng: jitter(body.near.lng) }));
    const { rows } = await query(
      `INSERT INTO users(role,name,lat,lng,capacity)
       SELECT $1, $5, t.lat, t.lng, $4
       FROM unnest($2::float8[], $3::float8[]) AS t(lat,lng)
       RETURNING id, role, lat, lng, capacity`,
      [role, at.map((p) => p.lat), at.map((p) => p.lng), body.rider_capacity, `eval-${role}`]);
    return rows;
  };
  const riders = await make('rider', body.riders);
  await Promise.all(riders.map((r) => locations.ping(r.id, r)));
  const actor = (u) => ({ id: u.id, token: sign(u) });
  res.status(201).json({
    riders: riders.map((r) => ({ ...actor(r), capacity: r.capacity })),
    restaurants: (await make('restaurant', body.restaurants)).map(actor),
    customers: (await make('customer', body.customers)).map(actor),
  });
});
