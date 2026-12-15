// Redis kuyruğunun worker tarafı: dağıtıcı + işi koşturan BullMQ worker + temizleyici.
//
//  • DAĞITICI (tek lider; kilit Redis'te): boş slot olduğunda süreç içi kuyrukla AYNI adil kuralla (pickNext) bir sonraki işi
//    seçer ve BullMQ'ya verir. Böylece BullMQ kuyruğunda en çok `concurrency` iş bulunur; adalet kuralı bizdedir.
//  • BULLMQ WORKER: işi teslim alır ve `runner(payload, { signal })` ile koşturur. maxStalledCount=0: takılan iş ASLA otomatik
//    yeniden koşturulmaz (testlerin yan etkisi var: kayıt oluşturma, sayaç artışı).
//  • NABIZ + TEMİZLEYİCİ (lider): koşan her işin kısa ömürlü nabız anahtarı vardır. Nabzı kesilen iş (worker çöktü/öldürüldü)
//    "altyapı hatası" ile FAILED kapatılır; yeniden denenmez.
//  • İPTAL: Redis bildirimi + (yedek olarak) nabız turunda bayrak okuma → koşan işin AbortSignal'i tetiklenir.
import crypto from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { pickNext } from '../jobQueue.js';
import { RedisStore, createRedis, redisOptionsFromEnv, CANCEL_MESSAGE } from './redisQueue.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export class RunWorker {
    /**
     * @param {{ runner: (payload:object, ctx:{signal:AbortSignal, job:object}) => Promise<object>,
     *           concurrency?: number, prefix?: string, redisOptions?: object,
     *           onReaped?: (job:object) => void, log?: Console }} opts
     */
    constructor({ runner, concurrency = 1, prefix = process.env.REDIS_PREFIX || 'tt', redisOptions = redisOptionsFromEnv(),
        onReaped = null, log = console,
        dispatchIntervalMs = 1000, reapIntervalMs = 10_000, heartbeatIntervalMs = 5000, heartbeatTtlSeconds = 20,
        reapGraceMs = 30_000, lockTtlMs = 10_000 } = {}) {
        this.runner = runner;
        this.concurrency = Math.max(1, concurrency);
        this.prefix = prefix;
        this.redisOptions = redisOptions;
        this.onReaped = onReaped;
        this.log = log;
        Object.assign(this, { dispatchIntervalMs, reapIntervalMs, heartbeatIntervalMs, heartbeatTtlSeconds, reapGraceMs, lockTtlMs });

        this.instanceId = crypto.randomUUID();
        this.redis = createRedis(redisOptions);
        this.store = new RedisStore(this.redis, { prefix });
        this.active = new Map();          // jobId -> AbortController
        this.accepting = true;
        this.lastReap = 0;
        this.ticking = false;
    }

    get bullName() { return 'runs'; }
    get bullOptions() { return { prefix: `${this.prefix}:bull` }; }
    bullConnection() { return { ...this.redisOptions, maxRetriesPerRequest: null }; }

    async start() {
        this.queue = new Queue(this.bullName, { connection: this.bullConnection(), ...this.bullOptions });
        this.queue.on('error', (e) => this.log.error('[Kuyruk] BullMQ kuyruk hatası:', e.message));
        this.bull = new Worker(this.bullName, (job) => this.process(job), {
            connection: this.bullConnection(), ...this.bullOptions,
            concurrency: this.concurrency,
            maxStalledCount: 0,           // takılan iş yeniden koşturulmaz (yan etkili testler)
            lockDuration: 60_000,
        });
        this.bull.on('error', (e) => this.log.error('[Kuyruk] BullMQ worker hatası:', e.message));
        this.bull.on('failed', (job, err) => { if (err?.message) this.log.warn?.(`[Kuyruk] BullMQ işi başarısız (${job?.id}): ${err.message}`); });

        // Bildirimler: yeni iş (dağıtıcıyı uyandır) ve iptal
        this.sub = createRedis(this.redisOptions);
        this.sub.on('message', (channel, message) => {
            if (channel === this.store.k.cancel) this.active.get(message)?.abort();
            else if (channel === this.store.k.wake) void this.tick();
        });
        await this.sub.subscribe(this.store.k.cancel, this.store.k.wake);

        await this.beat();
        this.timers = [
            setInterval(() => void this.tick(), this.dispatchIntervalMs),
            setInterval(() => void this.beat(), this.heartbeatIntervalMs),
        ];
        for (const t of this.timers) t.unref?.();
        void this.tick();
        return this;
    }

    /** Worker nabzı: API sağlık ucu canlı worker sayısını buradan görür. */
    async beat() {
        try { await this.redis.zadd(this.store.k.workers, Date.now(), this.instanceId); } catch { /* Redis geçici erişilemez */ }
    }

    // ─── DAĞITICI ───

    async isLeader() {
        const { redis, store } = this;
        if (await redis.ttRenewLock(store.k.lock, this.instanceId, this.lockTtlMs) === 1) return true;
        return (await redis.set(store.k.lock, this.instanceId, 'PX', this.lockTtlMs, 'NX')) === 'OK';
    }

    async tick() {
        if (this.ticking || !this.accepting) return;
        this.ticking = true;
        try {
            if (!(await this.isLeader())) return;
            await this.dispatch();
            if (Date.now() - this.lastReap >= this.reapIntervalMs) { this.lastReap = Date.now(); await this.reap(); }
        } catch (err) {
            this.log.error('[Kuyruk] dağıtıcı hatası:', err.message);
        } finally {
            this.ticking = false;
        }
    }

    async dispatch() {
        const { redis, store } = this;
        const snap = await store.snapshot();
        let free = this.concurrency - snap.runningIds.length;
        if (free <= 0 || !snap.pending.length) return;
        const pending = [...snap.pending];
        while (free > 0 && pending.length) {
            const [job] = pending.splice(pickNext(pending, snap.runningByOwner, snap.served), 1);
            const claimed = await redis.ttClaim(store.k.pending, store.k.running, store.k.job(job.id), job.id, new Date().toISOString());
            if (claimed !== 1) continue;               // bu arada iptal edilmiş
            snap.runningByOwner.set(job.owner, (snap.runningByOwner.get(job.owner) || 0) + 1);
            const served = await redis.incr(store.k.serveCounter);
            snap.served.set(job.owner, served);
            await redis.hset(store.k.served, job.owner, String(served));
            free--;
            try {
                await this.queue.add('run', { jobId: job.id }, { jobId: job.id, attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600 } });
            } catch (err) {
                this.log.error(`[Kuyruk] iş BullMQ'ya verilemedi (${job.id}):`, err.message);
                await store.finalize({ id: job.id }, 'failed', { error: 'Test kuyruğa teslim edilemedi (altyapı hatası).' });
            }
        }
        // Artık bekleyen/koşan işi kalmayan kullanıcıların adalet sayacını temizle
        const owners = new Set([...snap.pending.map(j => j.owner), ...snap.runningByOwner.keys()]);
        const stale = [...snap.served.keys()].filter(o => !owners.has(o));
        if (stale.length) await redis.hdel(store.k.served, ...stale);
    }

    /** Nabzı kesilen (worker'ı ölmüş) işleri altyapı hatasıyla kapatır. Yeniden denemez. */
    async reap() {
        const { redis, store } = this;
        const ids = await redis.smembers(store.k.running);
        for (const id of ids) {
            const rec = await store.getRaw(id);
            if (!rec) { await redis.srem(store.k.running, id); continue; }       // kayıt süresi dolmuş; sete takılı kalmasın
            if (!['dispatched', 'running'].includes(rec.rawStatus)) { await redis.srem(store.k.running, id); continue; }
            if (await redis.exists(store.k.hb(id))) continue;
            const since = Date.parse(rec.startedAt || rec.dispatchedAt || rec.queuedAt) || 0;
            if (Date.now() - since < this.reapGraceMs) continue;
            const closed = await store.finalize(rec, 'failed', { error: 'Test çalıştıran işçi süreç beklenmedik biçimde durdu (altyapı hatası). Testi tekrar başlatın.' });
            if (closed) {
                this.log.warn(`[Kuyruk] nabzı kesilen iş kapatıldı: ${id}`);
                try { this.onReaped?.(rec); } catch { /* temizlik best-effort */ }
            }
        }
    }

    // ─── İŞ KOŞTURMA ───

    async process(bullJob) {
        const { redis, store } = this;
        const id = bullJob.data?.jobId;
        let rec = await store.getRaw(id);
        if (!rec || !['dispatched', 'running'].includes(rec.rawStatus)) return;         // iptal/temizlenmiş
        if (rec.cancelRequested) { await store.finalize(rec, 'cancelled', { error: CANCEL_MESSAGE }); this.onReaped?.(rec); return; }
        if (await redis.ttStart(store.k.job(id), new Date().toISOString()) !== 1) return;
        rec = await store.getRaw(id);

        const ac = new AbortController();
        this.active.set(id, ac);
        const hbKey = store.k.hb(id);
        const setHb = () => redis.set(hbKey, '1', 'EX', this.heartbeatTtlSeconds).catch(() => {});
        await setHb();
        const hb = setInterval(async () => {
            await setHb();
            // Bildirim kaçmış olabilir (Redis yeniden bağlandı): bayrağı da oku
            try { if (!ac.signal.aborted && await redis.hget(store.k.job(id), 'cancel') === '1') ac.abort(); } catch { /* geçici */ }
        }, this.heartbeatIntervalMs);

        let status = 'completed', result = null, error = null;
        try {
            result = await this.runner(rec.payload, { signal: ac.signal, job: rec });
        } catch (err) {
            status = 'failed';
            error = err?.message || 'Bilinmeyen hata';
            this.log.error(`[Kuyruk] iş başarısız (${id}):`, err);
        } finally {
            clearInterval(hb);
            this.active.delete(id);
        }
        if (ac.signal.aborted && this.shutdownForced !== true) { status = 'cancelled'; result = null; error = CANCEL_MESSAGE; }
        if (this.shutdownForced === true && ac.signal.aborted) { status = 'failed'; result = null; error = 'Sunucu kapatılırken test yarıda kesildi. Testi tekrar başlatın.'; }
        await store.finalize(rec, status, { result, error });
        await redis.del(hbKey).catch(() => {});
    }

    // ─── KAPATMA ───

    /** Yeni iş dağıtmaz/almaz; koşan işleri en çok graceMs bekler, kalanları keser. Bekleyen işler Redis'te kalır. */
    async shutdown(graceMs = 60_000) {
        this.accepting = false;
        for (const t of this.timers || []) clearInterval(t);
        await this.bull?.pause(true).catch(() => {});       // yeni iş almayı bırak (yerel)
        const start = Date.now();
        while (this.active.size > 0 && Date.now() - start < graceMs) await sleep(250);
        const stillRunning = this.active.size;
        if (stillRunning) {
            this.shutdownForced = true;
            for (const ac of this.active.values()) ac.abort();
            const cut = Date.now();
            while (this.active.size > 0 && Date.now() - cut < 15_000) await sleep(250);
        }
        const queued = await this.redis.zcard(this.store.k.pending).catch(() => 0);
        await this.redis.zrem(this.store.k.workers, this.instanceId).catch(() => {});
        if ((await this.redis.get(this.store.k.lock).catch(() => null)) === this.instanceId) await this.redis.del(this.store.k.lock).catch(() => {});
        await this.bull?.close(true).catch(() => {});
        await this.queue?.close().catch(() => {});
        this.sub?.disconnect();
        this.redis.disconnect();
        return { stillRunning, queued };
    }
}
