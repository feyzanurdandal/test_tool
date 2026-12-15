import express from 'express';
import { env } from '../config/env.js';

// Mevcut ön yüzün kullandığı URL'ler korunarak (/api/scenarios/...)
// rotalar konularına göre ayrı dosyalara bölündü.
//
// Roller (APP_ROLE):
//   all      → hepsi (geliştirme / eski tek süreç davranışı)
//   api      → kayıt (browser) dışındaki her şey; kayıt uçlarını nginx recorder'a yönlendirir
//   recorder → yalnızca kayıt (browser) uçları; diğer router'lar şifreleme anahtarı vb. gerektirdiği için yüklenmez
const router = express.Router();
const role = env.APP_ROLE;

if (role === 'all' || role === 'recorder') router.use((await import('./browser.js')).default);
if (role !== 'recorder') {
    for (const name of ['projects', 'groups', 'scenarios', 'runs', 'reports', 'settings', 'users', 'maintenance']) {
        router.use((await import(`./${name}.js`)).default);
    }
}

export default router;
