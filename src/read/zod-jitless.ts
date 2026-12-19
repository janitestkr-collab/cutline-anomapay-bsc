import { z } from 'zod';

/**
 * Configure Zod v4 in jitless mode before any z.object() schema is constructed
 * so Zod never probes `new Function("")` under strict CSP (`script-src 'self'`).
 */
z.config({ jitless: true });

export { z };
