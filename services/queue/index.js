// QUEUE_DRIVER'a göre kuyruk istemcisi: memory (süreç içi, eski davranış) veya redis (API ile worker ayrı süreç).
import { env } from '../../config/env.js';
import { JobQueue } from '../jobQueue.js';

export const runQueue = env.QUEUE_DRIVER === 'redis'
    ? new (await import('./redisQueue.js')).RedisRunQueueClient({ concurrency: env.RUN_CONCURRENCY, maxQueued: env.MAX_QUEUED_RUNS, maxPerUser: env.MAX_QUEUED_PER_USER })
    : new JobQueue({ concurrency: env.RUN_CONCURRENCY, maxQueued: env.MAX_QUEUED_RUNS, maxPerUser: env.MAX_QUEUED_PER_USER,
        runner: (await import('./runJob.js')).executeJob });
