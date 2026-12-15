// Redis tabanlı test kuyruğu: depo (RedisStore) + API tarafı istemci (RedisRunQueueClient).
//
// Veri modeli (anahtar öneki varsayılan "tt"):
//   tt:job:{id}      HASH   iş kaydı (id, owner, priority, status, meta, payload, result, error, zaman damgaları, cancel)
//   tt:pending       ZSET   bekleyen işler (skor = sıra numarası; en eski önce)
//   tt:running       SET    slot tutan işler (dispatched + running)
//   tt:load          HASH   kullanıcı → bekleyen + koşan iş sayısı (kullanıcı başına sınır için)
//   tt:served        HASH   kullanıcı → slotu en son aldığı sıra (dönüşümlü adalet)
//   tt:serve_counter / tt:seq / tt:stats(avgMs)
//   tt:hb:{id}       STRING koşan işin canlılık işareti (kısa ömürlü)
//   tt:workers       ZSET   canlı worker'lar (skor = son görülme zamanı)
//
// Durumlar: queued → dispatched (dağıtıcı slot verdi) → running → completed | failed | cancelled.
// Dışarıya "dispatched" durumu "queued" olarak görünür.
//
// Güvenlik: Redis'e yalnızca kimlikler ve durum yazılır; senaryo adımları, AI anahtarları ve parolalar yazılmaz.
import crypto from 'node:crypto';
import Redis from 'ioredis';
import { pickNext, estimateWaitSeconds, QueueFullError, UserQueueFullError } from '../jobQueue.js';

export const FINISHED_TTL_S = 60 * 60;       // biten iş kaydı 1 saat sonra silinir (süreç içi kuyrukla aynı)
export const DEFAULT_AVG_MS = 120_000;
export const CANCEL_MESSAGE = 'Test iptal edildi.';

// ───────────────────────── Bağlantı ─────────────────────────

/** REDIS_URL veya REDIS_HOST/PORT/PASSWORD ortam değişkenlerinden bağlantı seçenekleri. */
export function redisOptionsFromEnv(source = process.env) {
    if (source.REDIS_URL) {
        const u = new URL(source.REDIS_URL);
        return {
            host: u.hostname, port: Number(u.port) || 6379,
            ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
            ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
            ...(u.pathname && u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) || 0 } : {}),
            ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
        };
    }
    return {
        host: source.REDIS_HOST || '127.0.0.1',
        port: Number(source.REDIS_PORT) || 6379,
        ...(source.REDIS_PASSWORD ? { password: source.REDIS_PASSWORD } : {}),
        db: Number(source.REDIS_DB) || 0,
    };
}

let lastErrorLog = 0;
export function createRedis(options = redisOptionsFromEnv(), extra = {}) {
    const redis = new Redis({ ...options, enableReadyCheck: true, ...extra });
    // 'error' dinleyicisi yoksa Node süreci çöker; ayrıca bağlantı koparsa günlük şişmesin.
    redis.on('error', (err) => {
        if (Date.now() - lastErrorLog > 10_000) { lastErrorLog = Date.now(); console.error('[Redis]', err.message); }
    });
    return redis;
}

// ───────────────────────── Lua betikleri (atomik geçişler) ─────────────────────────

const SCRIPTS = {
    // KEYS: pending, load, seq, job | ARGV: maxQueued, maxPerUser, owner, id, priority, meta, payload, queuedAt
    ttEnqueue: { keys: 4, lua: `
        if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then return -1 end
        local load = redis.call('HGET', KEYS[2], ARGV[3])
        if not load then load = '0' end
        if tonumber(load) >= tonumber(ARGV[2]) then return -2 end
        local seq = redis.call('INCR', KEYS[3])
        redis.call('HSET', KEYS[4], 'id', ARGV[4], 'owner', ARGV[3], 'priority', ARGV[5], 'status', 'queued',
            'meta', ARGV[6], 'payload', ARGV[7], 'queuedAt', ARGV[8], 'seq', seq)
        redis.call('ZADD', KEYS[1], seq, ARGV[4])
        redis.call('HINCRBY', KEYS[2], ARGV[3], 1)
        return seq` },
    // KEYS: pending, load, job | ARGV: id, finishedAt, error, ttl  → 1: bekleyen iş iptal edildi, 0: artık bekleyen değil
    ttCancelQueued: { keys: 3, lua: `
        if redis.call('ZREM', KEYS[1], ARGV[1]) == 1 then
            redis.call('HSET', KEYS[3], 'status', 'cancelled', 'error', ARGV[3], 'finishedAt', ARGV[2])
            local owner = redis.call('HGET', KEYS[3], 'owner')
            if owner then
                local l = redis.call('HINCRBY', KEYS[2], owner, -1)
                if l <= 0 then redis.call('HDEL', KEYS[2], owner) end
            end
            redis.call('EXPIRE', KEYS[3], ARGV[4])
            return 1
        end
        return 0` },
    // KEYS: pending, running, job | ARGV: id, dispatchedAt  → 1: slot verildi, 0: iş artık bekleyen değil (iptal edilmiş olabilir)
    ttClaim: { keys: 3, lua: `
        if redis.call('ZREM', KEYS[1], ARGV[1]) == 1 then
            redis.call('SADD', KEYS[2], ARGV[1])
            redis.call('HSET', KEYS[3], 'status', 'dispatched', 'dispatchedAt', ARGV[2])
            return 1
        end
        return 0` },
    // KEYS: job | ARGV: startedAt  → 1: koşmaya başladı, 0: iş artık dispatched/running değil
    ttStart: { keys: 1, lua: `
        local st = redis.call('HGET', KEYS[1], 'status')
        if st == 'dispatched' or st == 'running' then
            redis.call('HSET', KEYS[1], 'status', 'running', 'startedAt', ARGV[1])
            return 1
        end
        return 0` },
    // KEYS: running, load, job | ARGV: id, status, result, error, finishedAt, ttl
    // Yalnızca dispatched/running işi kapatır; zaten kapatılmış (iptal/temizlenmiş) işi canlandırmaz.
    ttFinalize: { keys: 3, lua: `
        local st = redis.call('HGET', KEYS[3], 'status')
        if st ~= 'dispatched' and st ~= 'running' then return 0 end
        redis.call('HSET', KEYS[3], 'status', ARGV[2], 'result', ARGV[3], 'error', ARGV[4], 'finishedAt', ARGV[5])
        redis.call('SREM', KEYS[1], ARGV[1])
        local owner = redis.call('HGET', KEYS[3], 'owner')
        if owner then
            local l = redis.call('HINCRBY', KEYS[2], owner, -1)
            if l <= 0 then redis.call('HDEL', KEYS[2], owner) end
        end
        redis.call('EXPIRE', KEYS[3], ARGV[6])
        return 1` },
    // KEYS: lock | ARGV: instanceId, ttlMs → kilit bizdeyse süresini uzatır
    ttRenewLock: { keys: 1, lua: `
        if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
        return 0` },
};

const parseJson = (text, fallback) => { if (!text) return fallback; try { return JSON.parse(text); } catch { return fallback; } };
const nonEmpty = (v) => (v === undefined || v === null || v === '' ? null : v);

/** HGETALL çıktısını iş kaydına çevirir. status: dışarıya dönük (dispatched → queued); rawStatus: gerçek durum. */
export function parseRecord(h) {
    if (!h || !h.id) return null;
    return {
        id: h.id,
        owner: h.owner,
        priority: Number(h.priority) || 0,
        status: h.status === 'dispatched' ? 'queued' : h.status,
        rawStatus: h.status,
        meta: parseJson(h.meta, {}),
        payload: parseJson(h.payload, {}),
        result: parseJson(h.result, null),
        error: nonEmpty(h.error),
        queuedAt: nonEmpty(h.queuedAt),
        dispatchedAt: nonEmpty(h.dispatchedAt),
        startedAt: nonEmpty(h.startedAt),
        finishedAt: nonEmpty(h.finishedAt),
        cancelRequested: h.cancel === '1',
        seq: Number(h.seq) || 0,
    };
}

// ───────────────────────── Depo ─────────────────────────

export class RedisStore {
    constructor(redis, { prefix = 'tt' } = {}) {
        this.redis = redis;
        this.prefix = prefix;
        for (const [name, def] of Object.entries(SCRIPTS)) {
            if (typeof redis[name] !== 'function') redis.defineCommand(name, { numberOfKeys: def.keys, lua: def.lua });
        }
        const p = (n) => `${prefix}:${n}`;
        this.k = {
            pending: p('pending'), running: p('running'), load: p('load'), served: p('served'),
            serveCounter: p('serve_counter'), seq: p('seq'), stats: p('stats'), workers: p('workers'),
            lock: p('dispatcher_lock'), wake: p('wake'), cancel: p('cancel'),
            job: (id) => `${prefix}:job:${id}`, hb: (id) => `${prefix}:hb:${id}`,
        };
    }

    async getRaw(id) {
        return parseRecord(await this.redis.hgetall(this.k.job(id)));
    }

    /** Sıralama/tahmin için tek seferde okunan görünüm: bekleyenler, kullanıcı başına koşan sayısı, adalet sayaçları. */
    async snapshot() {
        const { redis, k } = this;
        const [pendingIds, runningIds, servedHash, counter, avg] = await Promise.all([
            redis.zrange(k.pending, 0, -1), redis.smembers(k.running), redis.hgetall(k.served),
            redis.get(k.serveCounter), redis.hget(k.stats, 'avgMs'),
        ]);
        const pipe = redis.pipeline();
        for (const id of pendingIds) pipe.hmget(k.job(id), 'owner', 'priority');
        for (const id of runningIds) pipe.hget(k.job(id), 'owner');
        const rows = pendingIds.length || runningIds.length ? await pipe.exec() : [];
        const pending = [];
        pendingIds.forEach((id, i) => {
            const [, v] = rows[i];
            if (v && v[0]) pending.push({ id, owner: v[0], priority: Number(v[1]) || 0 });
        });
        const runningByOwner = new Map();
        runningIds.forEach((id, i) => {
            const [, owner] = rows[pendingIds.length + i];
            if (owner) runningByOwner.set(owner, (runningByOwner.get(owner) || 0) + 1);
        });
        const served = new Map(Object.entries(servedHash).map(([owner, n]) => [owner, Number(n) || 0]));
        return {
            pending, runningIds, runningByOwner, served,
            counter: Number(counter) || 0,
            avgDurationMs: Number(avg) || DEFAULT_AVG_MS,
        };
    }

    /** Bekleyen işlerin tahmini çalışma sırası (süreç içi kuyruktaki order() ile aynı simülasyon). */
    static order(snap) {
        const running = new Map(snap.runningByOwner);
        const served = new Map(snap.served);
        let counter = snap.counter;
        const remaining = [...snap.pending];
        const ordered = [];
        while (remaining.length) {
            const [job] = remaining.splice(pickNext(remaining, running, served), 1);
            running.set(job.owner, (running.get(job.owner) || 0) + 1);
            served.set(job.owner, ++counter);
            ordered.push(job.id);
        }
        return ordered;
    }

    /** İşi kapatır (CAS). Kapatıldıysa true. Ortalama süreyi tamamlanan işlerden günceller. */
    async finalize(rec, status, { result = null, error = null } = {}) {
        const now = new Date();
        const ok = await this.redis.ttFinalize(this.k.running, this.k.load, this.k.job(rec.id),
            rec.id, status, result == null ? '' : JSON.stringify(result), error || '', now.toISOString(), FINISHED_TTL_S);
        if (ok === 1 && status === 'completed' && rec.startedAt) {
            const took = now - new Date(rec.startedAt);
            if (Number.isFinite(took) && took > 0) {
                const avg = Number(await this.redis.hget(this.k.stats, 'avgMs')) || DEFAULT_AVG_MS;
                await this.redis.hset(this.k.stats, 'avgMs', String(avg * 0.7 + took * 0.3));
            }
        }
        return ok === 1;
    }
}

// ───────────────────────── API tarafı istemci ─────────────────────────

/**
 * Süreç içi JobQueue ile AYNI yöntem adlarına sahip (hepsi async) kuyruk istemcisi.
 * API süreci yalnızca iş ekler, durum okur ve iptal eder; işi worker koşturur.
 */
export class RedisRunQueueClient {
    constructor({ redis = null, prefix = process.env.REDIS_PREFIX || 'tt', concurrency = 1, maxQueued = 50, maxPerUser = Infinity } = {}) {
        this.redis = redis || createRedis();
        this.store = new RedisStore(this.redis, { prefix });
        this.concurrency = concurrency;
        this.maxQueued = maxQueued;
        this.maxPerUser = maxPerUser;
        this.accepting = true;
    }

    async ping() {
        return (await this.redis.ping()) === 'PONG';
    }

    async freeRoom() {
        return this.maxQueued - (await this.redis.zcard(this.store.k.pending));
    }

    async ownerLoad(owner) {
        return Number(await this.redis.hget(this.store.k.load, owner)) || 0;
    }

    async getActiveCount() {
        const [pending, running] = await Promise.all([this.redis.zcard(this.store.k.pending), this.redis.scard(this.store.k.running)]);
        return pending + running;
    }

    async enqueue({ owner, meta = {}, payload = {}, priority = 0 }) {
        if (this.accepting === false) throw Object.assign(new Error('Sunucu yeniden başlatılıyor; birkaç dakika sonra tekrar deneyin.'), { statusCode: 503 });
        const { k } = this.store;
        const id = crypto.randomUUID();
        const maxPerUser = Number.isFinite(this.maxPerUser) ? this.maxPerUser : 1_000_000_000;
        const r = await this.redis.ttEnqueue(k.pending, k.load, k.seq, k.job(id),
            this.maxQueued, maxPerUser, owner, id, priority, JSON.stringify(meta), JSON.stringify(payload), new Date().toISOString());
        if (r === -1) throw new QueueFullError();
        if (r === -2) throw new UserQueueFullError(this.maxPerUser);
        void this.redis.publish(k.wake, id).catch(() => {});     // dağıtıcıyı bekletmeden uyandır
        return this.view(await this.get(id));
    }

    async get(id) {
        return this.store.getRaw(id);
    }

    async view(job, snap = null) {
        if (!job) return null;
        let position = 0;
        let estimatedWaitSeconds = 0;
        if (job.rawStatus === 'queued') {
            snap = snap || await this.store.snapshot();
            position = RedisStore.order(snap).indexOf(job.id) + 1;
            estimatedWaitSeconds = estimateWaitSeconds(position, this.concurrency, snap.avgDurationMs);
        } else if (job.rawStatus === 'dispatched') {
            position = 1;       // slot verildi, worker alıyor
        }
        return {
            id: job.id, status: job.status, position, estimatedWaitSeconds,
            ...job.meta,
            result: job.result, error: job.error,
            queuedAt: job.queuedAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
        };
    }

    /** Bekleyen iş hemen kaldırılır; koşan işe iptal bayrağı + bildirim gönderilir (worker AbortSignal'i tetikler). */
    async cancel(id) {
        const { k } = this.store;
        const rec = await this.store.getRaw(id);
        if (!rec) return null;
        if (rec.rawStatus === 'queued') {
            const ok = await this.redis.ttCancelQueued(k.pending, k.load, k.job(id), id, new Date().toISOString(), CANCEL_MESSAGE, FINISHED_TTL_S);
            if (ok === 1) return this.store.getRaw(id);
        }
        const cur = await this.store.getRaw(id);
        if (cur && ['dispatched', 'running'].includes(cur.rawStatus)) {
            await this.redis.hset(k.job(id), 'cancel', '1');
            await this.redis.publish(k.cancel, id);
        }
        return this.store.getRaw(id);
    }

    /** Sahibinin SIRADA bekleyen tüm işlerini iptal eder; iptal edilen kayıtları döner. */
    async cancelQueued(owner) {
        const ids = await this.redis.zrange(this.store.k.pending, 0, -1);
        const pipe = this.redis.pipeline();
        ids.forEach(id => pipe.hget(this.store.k.job(id), 'owner'));
        const owners = ids.length ? await pipe.exec() : [];
        const cancelled = [];
        for (let i = 0; i < ids.length; i++) {
            if (owners[i][1] !== owner) continue;
            const rec = await this.cancel(ids[i]);
            if (rec?.status === 'cancelled') cancelled.push(rec);
        }
        return cancelled;
    }

    /** Sahibine ait (owner verilmezse herkese ait) aktif işler. */
    async listActive(owner) {
        const snap = await this.store.snapshot();
        const ids = [...snap.pending.map(j => j.id), ...snap.runningIds];
        const pipe = this.redis.pipeline();
        ids.forEach(id => pipe.hgetall(this.store.k.job(id)));
        const rows = ids.length ? await pipe.exec() : [];
        const jobs = rows.map(([, h]) => parseRecord(h))
            .filter(j => j && (j.status === 'queued' || j.status === 'running') && (owner === undefined || j.owner === owner))
            .sort((a, b) => a.seq - b.seq);
        return Promise.all(jobs.map(j => this.view(j, snap)));
    }

    async stats() {
        const { k } = this.store;
        const [running, queued, avg] = await Promise.all([this.redis.scard(k.running), this.redis.zcard(k.pending), this.redis.hget(k.stats, 'avgMs')]);
        return { running, queued, concurrency: this.concurrency, maxQueued: this.maxQueued, avgDurationMs: Math.round(Number(avg) || DEFAULT_AVG_MS) };
    }

    /** Canlı worker sayısı (son 15 sn içinde nabız gönderenler). */
    async workerCount() {
        const now = Date.now();
        await this.redis.zremrangebyscore(this.store.k.workers, 0, now - 60_000);
        return this.redis.zcount(this.store.k.workers, now - 15_000, '+inf');
    }

    /** API kapanırken: yeni iş alınmaz. İşler worker'dadır; API'nin kapanması koşan testleri etkilemez. */
    async shutdown() {
        this.accepting = false;
        const queued = await this.redis.zcard(this.store.k.pending).catch(() => 0);
        this.redis.disconnect();
        return { stillRunning: 0, queued };
    }
}
