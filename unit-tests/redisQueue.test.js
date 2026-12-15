// Redis kuyruğu entegrasyon testleri. REDIS_TEST_URL yoksa atlanır (örn. redis://:parola@127.0.0.1:6390).
import './setup-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRedis, redisOptionsFromEnv, RedisRunQueueClient } from '../services/queue/redisQueue.js';
import { RunWorker } from '../services/queue/redisWorker.js';
import { QueueFullError, UserQueueFullError } from '../services/jobQueue.js';

const URL_ = process.env.REDIS_TEST_URL;
const skip = URL_ ? false : 'REDIS_TEST_URL tanımlı değil';
const opts = URL_ ? redisOptionsFromEnv({ REDIS_URL: URL_ }) : null;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); }
    throw new Error('zaman aşımı');
}

function setup({ concurrency = 1, maxQueued = 50, maxPerUser = 10, runner, workerOpts = {} } = {}) {
    const prefix = 'tt_test_' + crypto.randomBytes(4).toString('hex');
    const redis = createRedis(opts);
    const client = new RedisRunQueueClient({ redis, prefix, concurrency, maxQueued, maxPerUser });
    const make = () => new RunWorker({ runner, concurrency, prefix, redisOptions: opts, log: { error() {}, warn() {}, log() {} },
        dispatchIntervalMs: 100, heartbeatIntervalMs: 200, heartbeatTtlSeconds: 1, reapIntervalMs: 200, reapGraceMs: 300, ...workerOpts });
    const cleanup = async (...workers) => {
        for (const w of workers) await w.shutdown(500).catch(() => {});
        const keys = await redis.keys(prefix + ':*');
        if (keys.length) await redis.del(...keys);
        redis.disconnect();
    };
    return { prefix, redis, client, make, cleanup };
}

test('iş eklenir, worker koşturur, sonuç ve süre okunur', { skip }, async () => {
    const ran = [];
    const { client, make, cleanup } = setup({ runner: async (payload) => { ran.push(payload); return { ok: true }; } });
    const worker = await make().start();
    try {
        const job = await client.enqueue({ owner: 'ali', payload: { scenarioId: 7 }, meta: { scenarioName: 'S' } });
        assert.equal(job.status, 'queued');
        const done = await until(async () => { const v = await client.view(await client.get(job.id)); return v.status === 'completed' && v; });
        assert.deepEqual(done.result, { ok: true });
        assert.deepEqual(ran, [{ scenarioId: 7 }]);
        assert.equal(done.scenarioName, 'S');
    } finally { await cleanup(worker); }
});

test('eşzamanlılık sınırı aşılmaz; bekleyen işler sırayla koşar', { skip }, async () => {
    let cur = 0, max = 0;
    const { client, make, cleanup } = setup({ concurrency: 2, runner: async () => { cur++; max = Math.max(max, cur); await sleep(300); cur--; return {}; } });
    const worker = await make().start();
    try {
        const jobs = [];
        for (let i = 0; i < 5; i++) jobs.push(await client.enqueue({ owner: 'u' + (i % 2), payload: { i } }));
        await until(async () => (await Promise.all(jobs.map(async j => (await client.get(j.id)).status))).every(s => s === 'completed'), 15000);
        assert.equal(max, 2);
    } finally { await cleanup(worker); }
});

test('adalet: az işi olan kullanıcı, çok iş ekleyenin arkasında kalmaz', { skip }, async () => {
    const order = [];
    const { client, make, cleanup } = setup({ concurrency: 1, runner: async (p) => { order.push(p.o); await sleep(120); return {}; } });
    try {
        for (let i = 0; i < 4; i++) await client.enqueue({ owner: 'a', payload: { o: 'a' } });
        await client.enqueue({ owner: 'b', payload: { o: 'b' } });
        const worker = await make().start();
        try {
            await until(() => order.length === 5, 15000);
            assert.ok(order.indexOf('b') <= 2, 'b ilk üç içinde olmalı: ' + order.join(''));
        } finally { await cleanup(worker); }
    } finally { /* cleanup yukarıda */ }
});

test('limitler: toplam ve kullanıcı başına', { skip }, async () => {
    const { client, cleanup } = setup({ maxQueued: 3, maxPerUser: 2, runner: async () => ({}) });
    try {
        await client.enqueue({ owner: 'a', payload: {} });
        await client.enqueue({ owner: 'a', payload: {} });
        await assert.rejects(client.enqueue({ owner: 'a', payload: {} }), UserQueueFullError);
        await client.enqueue({ owner: 'b', payload: {} });
        await assert.rejects(client.enqueue({ owner: 'c', payload: {} }), QueueFullError);
        assert.equal(await client.freeRoom(), 0);
        assert.equal(await client.ownerLoad('a'), 2);
    } finally { await cleanup(); }
});

test('sıradaki iş iptal edilir; toplu iptal yalnızca sahibine dokunur', { skip }, async () => {
    const { client, cleanup } = setup({ runner: async () => ({}) });   // worker yok: işler sırada kalır
    try {
        const a1 = await client.enqueue({ owner: 'a', payload: {} });
        await client.enqueue({ owner: 'a', payload: {} });
        const b1 = await client.enqueue({ owner: 'b', payload: {} });
        assert.equal((await client.cancel(a1.id)).status, 'cancelled');
        const cancelled = await client.cancelQueued('a');
        assert.equal(cancelled.length, 1);
        assert.equal((await client.get(b1.id)).status, 'queued');
        assert.equal(await client.ownerLoad('a'), 0);
    } finally { await cleanup(); }
});

test('koşan iş iptal edilince runner AbortSignal alır ve iş cancelled olur', { skip }, async () => {
    let aborted = false;
    const { client, make, cleanup } = setup({ runner: (p, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(new Error('abort')); });
    }) });
    const worker = await make().start();
    try {
        const job = await client.enqueue({ owner: 'a', payload: {} });
        await until(async () => (await client.get(job.id)).status === 'running');
        await client.cancel(job.id);
        const rec = await until(async () => { const r = await client.get(job.id); return r.status === 'cancelled' && r; });
        assert.ok(aborted);
        assert.equal(rec.error, 'Test iptal edildi.');
    } finally { await cleanup(worker); }
});

test('worker ölürse nabzı kesilen iş altyapı hatasıyla kapanır ve yeniden koşturulmaz', { skip }, async () => {
    let runs = 0, release;
    const { client, make, cleanup, prefix } = setup({ runner: () => { runs++; return new Promise(r => { release = r; }); } });
    const dying = await make().start();
    const job = await client.enqueue({ owner: 'a', payload: {} });
    await until(async () => (await client.get(job.id)).status === 'running');
    // Ölümü taklit et: zamanlayıcıları ve bağlantıları öldür, kapanış kodu çalışmasın
    for (const t of dying.timers) clearInterval(t);
    await dying.bull.close(true).catch(() => {});
    await dying.queue.close().catch(() => {});
    dying.sub.disconnect();
    dying.redis.disconnect();
    await sleep(300);
    const survivor = await make().start();
    try {
        const rec = await until(async () => { const r = await client.get(job.id); return r.status === 'failed' && r; }, 15000);
        assert.match(rec.error, /altyapı hatası/);
        await sleep(500);
        assert.equal(runs, 1, 'iş ikinci kez koşmamalı');
        assert.ok(prefix);
    } finally { release?.({}); await cleanup(survivor); }
});

test('API yeniden başlasa da sıradaki işler kalır (kalıcılık)', { skip }, async () => {
    const { client, redis, prefix, cleanup } = setup({ runner: async () => ({}) });
    try {
        const job = await client.enqueue({ owner: 'a', payload: { x: 1 } });
        const client2 = new RedisRunQueueClient({ redis: createRedis(opts), prefix, concurrency: 1 });
        const v = await client2.view(await client2.get(job.id));
        assert.equal(v.status, 'queued');
        assert.equal(v.position, 1);
        assert.equal((await client2.listActive('a')).length, 1);
        client2.redis.disconnect();
    } finally { await cleanup(); }
});
