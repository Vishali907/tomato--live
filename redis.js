import Redis from 'ioredis';
import { config } from './config.js';

const make = () => {
  const client = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  client.on('error', (e) => console.error('redis error', e.message));
  return client;
};

export const redis = make();
export const subscriber = make(); // a subscribed connection cannot run other commands
export const queueConnection = make();
