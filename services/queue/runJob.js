// Kuyruktaki bir testi koşturur. Redis'e yalnızca kimlikler yazılır; proje/senaryo (adımlar, AI ayarları) burada DPU'dan okunur.
import dpu from '../../config/dpuService.js';
import { browserSessions } from '../browserSessions.js';
import { executeScenario } from '../testRunner.js';

export async function executeJob(payload, { signal } = {}) {
    const { projectId, scenarioId, liveId } = payload || {};
    try {
        const project = await dpu.findOne('projeler', { id: { eq: projectId } });
        if (!project) throw new Error('Proje bulunamadı (silinmiş olabilir).');
        const scenario = await dpu.findOne('senaryolar', { id: { eq: scenarioId } });
        if (!scenario) throw new Error('Senaryo bulunamadı (silinmiş olabilir).');
        if (!scenario.adimlar) throw new Error('Senaryonun yapay zeka adımları çevrilmemiş.');
        const liveFramePath = liveId ? await browserSessions.prepareLive(liveId) : null;
        // Çok sayıda canlı izleyici varsa kare sıklığı düşürülür (CPU/ağ tasarrufu).
        const liveFrameIntervalMs = liveId ? Math.min(3000, 900 + 300 * Math.max(0, browserSessions.liveRunningCount() - 1)) : 0;
        return await executeScenario(project, scenario, { liveFramePath, liveFrameIntervalMs, signal });
    } finally {
        if (liveId) browserSessions.finishLive(liveId);
    }
}
