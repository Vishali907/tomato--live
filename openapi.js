const json = (properties, required = Object.keys(properties)) => ({
  required: true,
  content: { 'application/json': { schema: { type: 'object', required, properties } } },
});
const str = { type: 'string' };
const num = { type: 'number' };
const pt = { type: 'object', properties: { lat: num, lng: num } };
const param = (name, where = 'path') => ({ name, in: where, required: true, schema: str });

function op(tag, summary, { body, params, open, codes = [200] } = {}) {
  return {
    tags: [tag], summary,
    ...(body && { requestBody: body }),
    ...(params && { parameters: params }),
    ...(open && { security: [] }),
    responses: Object.fromEntries([
      ...codes.map((c) => [c, { description: 'Success' }]),
      ['default', { description: 'Error: { "error": { "code", "message", "details?" } }' }],
    ]),
  };
}

const items = { type: 'array', items: { type: 'object', properties: { name: str, qty: num, price: num } } };
const statuses = { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] };

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live API', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  security: [{ bearer: [] }],
  paths: {
    '/api/auth/register': { post: op('auth', 'Register (customer, restaurant, rider)', { open: true, codes: [201], body: json({ email: str, password: str, role: str, name: str, location: pt }, ['email', 'password', 'role', 'name']) }) },
    '/api/auth/login': { post: op('auth', 'Log in', { open: true, body: json({ email: str, password: str }) }) },
    '/api/restaurants': { get: op('orders', 'List restaurants', { open: true }) },
    '/api/orders': { post: op('orders', 'Create an order (idempotent)', { codes: [201, 200], params: [param('Idempotency-Key', 'header')], body: json({ restaurant_id: str, items, delivery_location: pt }, ['restaurant_id']) }) },
    '/api/orders/{id}': { get: op('orders', 'Get an order', { params: [param('id')] }) },
    '/api/orders/{id}/status': { post: op('orders', 'Change status', { params: [param('id')], body: json({ status: statuses }) }) },
    '/api/orders/{id}/track': { get: op('tracking', 'SSE stream: snapshot, status, payment, rider_assigned, location', { params: [param('id')] }) },
    '/api/riders/{id}/location': { post: op('riders', 'Location ping, every 5 s', { params: [param('id')], body: json({ lat: num, lng: num }) }) },
    '/api/riders/{id}/offers': { get: op('riders', 'Pending offers', { params: [param('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('riders', 'Accept an offer', { params: [param('id'), param('offerId')] }) },
    '/api/payments/webhook': { post: op('payments', 'Signed payment webhook', { open: true, params: [param('X-Signature', 'header')], body: json({ id: str, type: str, data: { type: 'object', properties: { order_id: str, amount: num } } }) }) },
    '/api/support/ask': { post: op('support', 'Ask about an order', { body: json({ order_id: str, question: str }, ['question']) }) },
    '/api/ops/delays': { get: op('support', 'Delay reasons (admin)') },
    '/api/eval/actors': { post: op('testing', 'Create test actors (needs ENABLE_EVAL=true)', { open: true, codes: [201], body: json({ riders: num, restaurants: num, customers: num, near: pt, rider_capacity: num }, ['near']) }) },
  },
};
