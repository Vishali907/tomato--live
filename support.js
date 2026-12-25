import { query } from '../db.js';
import { config } from '../config.js';
import { notFound } from '../lib/errors.js';
import { eta, getOrder } from './orders.js';

/** Rule-based, so ops reports are repeatable and auditable. */
export function classifyDelay(order, events, now = Date.now()) {
  const at = Object.fromEntries(events.map((e) => [e.type, new Date(e.at).getTime()]));
  const mins = (from, to = now) => (to - from) / 60000;
  if (order.status === 'CANCELLED') return 'CANCELLED';
  if (order.status === 'DELIVERED') return mins(at.PLACED, at.DELIVERED) > 45 ? 'DELIVERED_LATE' : 'ON_TIME';
  if (order.status === 'PLACED') {
    if (order.payment_status !== 'PAID') return mins(at.PLACED) > 5 ? 'PAYMENT_PENDING' : 'ON_TIME';
    return mins(at.PAID) > 5 ? 'RESTAURANT_SLOW_TO_ACCEPT' : 'ON_TIME';
  }
  if (order.status === 'ACCEPTED') return mins(at.ACCEPTED) > 20 ? 'KITCHEN_DELAY' : 'ON_TIME';
  if (order.status === 'READY') {
    if (!order.rider_id) return mins(at.READY) > 2 ? 'NO_RIDER_AVAILABLE' : 'ON_TIME';
    return mins(at.RIDER_ASSIGNED) > 10 ? 'RIDER_SLOW_TO_PICKUP' : 'ON_TIME';
  }
  return mins(at.PICKED_UP) > 30 ? 'SLOW_IN_TRANSIT' : 'ON_TIME';
}

async function facts(user, orderId) {
  const order = await getOrder(user, orderId);
  const timeline = (await query(
    'SELECT type, at FROM order_events WHERE order_id=$1 ORDER BY id', [orderId])).rows;
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_assigned: Boolean(order.rider_id),
    eta_seconds: await eta(order),
    delay_reason: classifyDelay(order, timeline),
    timeline,
  };
}

const PHRASES = {
  PLACED: 'has been placed and is waiting for the restaurant',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};
const REASONS = {
  ON_TIME: 'Our records show no unusual delay.',
  PAYMENT_PENDING: 'We have not received your payment confirmation yet.',
  RESTAURANT_SLOW_TO_ACCEPT: 'The restaurant has not accepted it yet.',
  KITCHEN_DELAY: 'The kitchen is taking longer than usual.',
  NO_RIDER_AVAILABLE: 'We are still looking for a free rider nearby.',
  RIDER_SLOW_TO_PICKUP: 'The rider is taking longer than usual to pick it up.',
  SLOW_IN_TRANSIT: 'The trip to you is taking longer than usual.',
  DELIVERED_LATE: 'It arrived later than our 45 minute target.',
  CANCELLED: '',
};

export function template(f) {
  let text = `Your order ${PHRASES[f.status]}. ${REASONS[f.delay_reason]}`;
  if (f.status === 'READY' && f.rider_assigned) text += ' A rider is assigned.';
  if (f.eta_seconds > 0) text += ` Estimated arrival in about ${Math.ceil(f.eta_seconds / 60)} minutes.`;
  return text.trim();
}

/** Tool-calling loop. The model sees only data returned by the tool. */
async function askModel(question, orderId, user) {
  const tools = [{
    name: 'get_order_facts',
    description: 'Read the live status, payment, rider, ETA, delay reason and timeline of the order.',
    input_schema: { type: 'object', properties: {} },
  }];
  const messages = [{ role: 'user', content: question }];
  let used = false;
  for (let turn = 0; turn < 3; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': config.anthropicApiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        model: config.anthropicModel,
        max_tokens: 1000,
        system: 'You are food delivery support. Call get_order_facts before answering. Use only the facts it returns. Never guess a status, time or reason. Answer in two or three sentences.',
        tools,
        messages,
      }),
    });
    if (!res.ok) throw new Error(`model request failed: ${res.status}`);
    const reply = await res.json();
    const calls = reply.content.filter((b) => b.type === 'tool_use');
    if (!calls.length) {
      const text = reply.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      return used && text ? text : null; // an answer without a tool call is not trusted
    }
    messages.push({ role: 'assistant', content: reply.content });
    const results = [];
    for (const call of calls) {
      // The order id comes from the authorised request, never from the model.
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(await facts(user, orderId)) });
      used = true;
    }
    messages.push({ role: 'user', content: results });
  }
  return null;
}

// Reject answers that claim a stage the order has not reached.
export function isGrounded(answer, f) {
  const reached = new Set(f.timeline.map((e) => e.type));
  const claims = {
    DELIVERED: /\b(has been|was|is|been) delivered\b/i,
    PICKED_UP: /\b(picked (it )?up|on (the|its) way|out for delivery)\b/i,
    CANCELLED: /\bcancell?ed\b/i,
  };
  return Object.entries(claims).every(([stage, re]) => reached.has(stage) || !re.test(answer));
}

export async function ask(user, { order_id: orderId, question }) {
  if (!orderId) {
    const latest = (await query(
      'SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [user.id])).rows[0];
    if (!latest) throw notFound('Order');
    orderId = latest.id;
  }
  const f = await facts(user, orderId); // also enforces access
  let answer = null;
  let source = 'rules';
  if (config.anthropicApiKey) {
    try {
      const text = await askModel(question, orderId, user);
      if (text && isGrounded(text, f)) { answer = text; source = 'model'; }
    } catch (e) {
      console.error('support model failed, using rules:', e.message);
    }
  }
  return {
    answer: answer || template(f),
    source,
    order_id: f.order_id,
    status: f.status,
    eta_seconds: f.eta_seconds,
    delay_reason: f.delay_reason,
    tool_calls: [{ name: 'get_order_facts', input: { order_id: orderId } }],
  };
}

export async function delayReport() {
  const { rows } = await query(
    "SELECT * FROM orders WHERE status NOT IN ('CANCELLED','DELIVERED') ORDER BY created_at LIMIT 500");
  const events = await query(
    'SELECT order_id,type,at FROM order_events WHERE order_id = ANY($1) ORDER BY id', [rows.map((r) => r.id)]);
  const byOrder = new Map();
  for (const e of events.rows) byOrder.set(e.order_id, [...(byOrder.get(e.order_id) || []), e]);
  const counts = {};
  const all = rows.map((o) => {
    const reason = classifyDelay(o, byOrder.get(o.id) || []);
    counts[reason] = (counts[reason] || 0) + 1;
    return { order_id: o.id, status: o.status, delay_reason: reason };
  });
  return { counts, delayed: all.filter((o) => o.delay_reason !== 'ON_TIME') };
}
