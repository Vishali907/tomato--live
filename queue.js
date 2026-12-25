import { Queue, Worker } from 'bullmq';
import { queueConnection } from '../redis.js';

const NAME = 'dispatch';
const queue = new Queue(NAME, {
  connection: queueConnection,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100 },
});

export const enqueueDispatch = (orderId) => queue.add('dispatch', { orderId });
export const enqueueExpiry = (offerId, delay) => queue.add('expire', { offerId }, { delay });

export function startWorker(handlers) {
  const worker = new Worker(NAME, (job) => handlers[job.name](job.data), {
    connection: queueConnection.duplicate(),
    concurrency: 10,
  });
  worker.on('failed', (job, e) => console.error('job failed', job?.name, e.message));
  return worker;
}
export const closeQueue = () => queue.close();
