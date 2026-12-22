import { z } from 'zod';

/**
 * 生产严格 CSP（script-src 'self'，无 'unsafe-eval'）兼容初始化：
 * 在任意 Zod v4 Schema 编译前关闭 JIT `new Function("")` 探测，保证严格 CSP 下零启动期 eval 违规。
 */
z.config({ jitless: true });

export { z };
