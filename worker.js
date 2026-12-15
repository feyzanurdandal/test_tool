// Worker girişi: Redis kuyruğundan testleri alıp Playwright/Chromium ile koşturur. HTTP API sunmaz.
// env.js ilk import olmalı (APP_ROLE=worker varsayılır).
process.env.APP_ROLE = 'worker';
process.env.QUEUE_DRIVER = 'redis';
// Statik import'lar öne alındığı için env'den sonra yüklenmesi gereken her şey dinamik import edilir.
const { env } = await import('./config/env.js');
const http = await import('node:http');
const { registerHostPolicy } = await import('./services/hostPolicyService.js');
const { RunWorker } = await import('./services/queue/redisWorker.js');
const { executeJob } = await import('./services/queue/runJob.js');
const { browserSessions } = await import('./services/browserSessions.js');

process.umask(0o077);
registerHostPolicy();
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason));
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
    setTimeout(() => process.exit(1), 100).unref();
});

const worker = await new RunWorker({
    runner: executeJob,
    concurrency: env.RUN_CONCURRENCY,
    // Worker ölüp iş nabızsız kalırsa canlı izleme "bitti" görünsün
    onReaped: (job) => { if (job.payload?.liveId) browserSessions.finishLive(job.payload.liveId); },
}).start();

// Yalnızca loopback: Docker healthcheck için
const port = Number(process.env.WORKER_HEALTH_PORT) || 3001;
const health = http.default.createServer((req, res) => {
    res.writeHead(req.url === '/live' ? 200 : 404).end(req.url === '/live' ? 'UP' : '');
}).listen(port, '127.0.0.1');

console.log(`Worker hazır (eşzamanlı test: ${env.RUN_CONCURRENCY}).`);

let stopping = false;
async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log(`[${signal}] Worker kapanıyor: yeni iş alınmıyor, koşan testler bekleniyor...`);
    health.close();
    const graceMs = (Number(process.env.SHUTDOWN_GRACE_SECONDS) || 90) * 1000;
    const result = await worker.shutdown(graceMs);
    if (result.stillRunning) console.warn(`Süre doldu: ${result.stillRunning} test yarıda kesildi.`);
    process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
