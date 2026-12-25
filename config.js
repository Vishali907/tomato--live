const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEval: process.env.ENABLE_EVAL === 'true',
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  offerTimeoutMs: num(process.env.OFFER_TIMEOUT_MS, 30_000),
  dispatchRadiusKm: num(process.env.DISPATCH_RADIUS_KM, 5),
  riderStaleMs: num(process.env.RIDER_STALE_MS, 60_000),
  sweepMs: num(process.env.SWEEP_MS, 2_000),
  riderSpeedKmh: num(process.env.RIDER_SPEED_KMH, 20),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
};

if (process.env.NODE_ENV === 'production' && config.jwtSecret === 'dev-only-secret') {
  throw new Error('JWT_SECRET must be set in production');
}
