// Ortam değişkenlerini yükler ve zorunlu olanları doğrular (fail-fast).
// server.js'in İLK import'u olmalıdır; diğer modüller process.env'i yükleme
// anında okuduğu için sıralama önemlidir.
import dotenv from 'dotenv';

dotenv.config();

// ─── ÇALIŞMA ROLÜ ───
// all      : tek süreç (eski davranış). API + test koşucusu + tarayıcıdan kayıt aynı süreçte.
// api      : arayüz ve API; Chromium AÇMAZ. Testler Redis kuyruğuna eklenir.
// worker   : kuyruktan test alıp koşturur (Playwright + Chromium). HTTP arayüzü yoktur (yalnızca sağlık ucu).
// recorder : tarayıcıdan kayıt ve canlı izleme görüntüsü (durumlu Chromium oturumları).
// Kuyruk sürücüsü: memory (süreç içi, eski davranış) | redis (kalıcı, süreçler arası).
const ROLES = ['all', 'api', 'worker', 'recorder'];
const DRIVERS = ['memory', 'redis'];
const APP_ROLE = String(process.env.APP_ROLE || 'all').trim().toLowerCase();
const QUEUE_DRIVER = String(process.env.QUEUE_DRIVER || 'memory').trim().toLowerCase();

if (!ROLES.includes(APP_ROLE)) {
    console.error(`APP_ROLE geçersiz: "${process.env.APP_ROLE}". Geçerli değerler: ${ROLES.join(', ')}`);
    process.exit(1);
}
if (!DRIVERS.includes(QUEUE_DRIVER)) {
    console.error(`QUEUE_DRIVER geçersiz: "${process.env.QUEUE_DRIVER}". Geçerli değerler: ${DRIVERS.join(', ')}`);
    process.exit(1);
}
if (['api', 'worker'].includes(APP_ROLE) && QUEUE_DRIVER !== 'redis') {
    console.error(`APP_ROLE=${APP_ROLE} için QUEUE_DRIVER=redis zorunludur (süreçler arası kuyruk).`);
    process.exit(1);
}
if (QUEUE_DRIVER === 'redis' && !process.env.REDIS_URL && !process.env.REDIS_HOST) {
    console.error('QUEUE_DRIVER=redis için REDIS_URL veya REDIS_HOST tanımlanmalıdır.');
    process.exit(1);
}

// Rol başına zorunlu gizli değerler: worker JWT_SECRET'ı, recorder ENCRYPTION_KEY'i görmek zorunda değildir
// (her servis yalnızca ihtiyacı olan sırrı alır).
const needsJwt = APP_ROLE !== 'worker';
const needsEncryption = APP_ROLE !== 'recorder';
const requiredEnvVars = [...(needsJwt ? ['JWT_SECRET'] : []), ...(needsEncryption ? ['ENCRYPTION_KEY'] : [])];
const missingVars = requiredEnvVars.filter((key) => !process.env[key] || process.env[key].trim() === '');

if (missingVars.length > 0) {
    console.error('Ortam değişkenleri eksik!');
    console.error(`Eksik Değişkenler: ${missingVars.join(', ')}`);
    console.error('Lütfen .env dosyanızı kontrol edin ve zorunlu anahtarları tanımlayın.');
    process.exit(1);
}

// ENCRYPTION_KEY: 64 hex karakter (32 byte, AES-256)
if (needsEncryption && !/^[a-fA-F0-9]{64}$/.test(process.env.ENCRYPTION_KEY)) {
    console.error('GÜVENLİK HATASI: ENCRYPTION_KEY formatı geçersiz!');
    console.error('ENCRYPTION_KEY 64 karakterlik hex string olmalıdır (Örn: openssl rand -hex 32).');
    process.exit(1);
}

const dpuVars = ['DPU_BASE_URL', 'DPU_API_KEY', 'DPU_PROJECT_CODE', 'DPU_USER_EMAIL', 'DPU_USER_PASSWORD'];
const missingDpu = dpuVars.filter((key) => !process.env[key]);
if (missingDpu.length > 0) {
    console.warn(`UYARI: DPU Base bağlantı değişkenleri eksik: ${missingDpu.join(', ')}`);
}

if (process.env.NODE_ENV === 'production') {
    if (needsJwt) {
        const secret = process.env.JWT_SECRET;
        if (secret.length < 32 || new Set(secret).size < 10 || /your_|test-secret|change.?me|placeholder/i.test(secret)) {
            console.error('Production JWT_SECRET güçlü ve rastgele olmalıdır (en az 32 karakter).');
            process.exit(1);
        }
    }
    if (missingDpu.length) {
        console.error('Production DPU bağlantı ayarları zorunludur.');
        process.exit(1);
    }
    try {
        const base = new URL(process.env.DPU_BASE_URL);
        if (base.protocol !== 'https:' || base.username || base.password) throw new Error();
    } catch {
        console.error('Production DPU_BASE_URL kimlik bilgisi içermeyen HTTPS adresi olmalıdır.');
        process.exit(1);
    }
}

export const env = {
    NODE_ENV: process.env.NODE_ENV || 'development',
    PORT: Number(process.env.PORT) || 3000,
    APP_ROLE,
    QUEUE_DRIVER,
    JWT_SECRET: process.env.JWT_SECRET,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    // Aynı anda koşan test sayısı. Her test ≈ 0,7-1 GB RAM ve ≈ 0,5-1 çekirdek kullanır;
    // varsayılan 2 küçük sunucular için bilinçli olarak düşük tutulmuştur (fazlası sırada bekler).
    // Redis kuyruğunda bu değer TOPLAM slot sayısıdır (worker aynı değeri kullanır).
    RUN_CONCURRENCY: Math.max(1, Number(process.env.RUN_CONCURRENCY) || 2),
    MAX_QUEUED_RUNS: Math.max(1, Number(process.env.MAX_QUEUED_RUNS) || 200),
    // Toplu çalıştırma tek istekte en fazla 50 senaryo alır; kullanıcı başına sınır buna uygun olmalıdır.
    MAX_QUEUED_PER_USER: Math.max(1, Number(process.env.MAX_QUEUED_PER_USER) || 50),
    RECORD_MAX: Math.max(1, Number(process.env.RECORD_MAX) || 2),
    COOKIE_SECURE: process.env.COOKIE_SECURE === 'true',
};

export default env;
