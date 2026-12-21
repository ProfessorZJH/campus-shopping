import { z } from 'zod';

/**
 * Strict CSP (`script-src 'self'`, no `'unsafe-eval'`) guard for Zod v4:
 * Disables Zod v4's `new Function("")` JIT compiler probe before any schema initializes.
 */
z.config({ jitless: true });
