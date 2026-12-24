import { SandboxWorkerClient } from './scheduler.ts';

let sharedClient: SandboxWorkerClient | null = null;

/**
 * Shared bounded Worker pool across `GuideConversation.vue` live streaming rows
 * and settled history messages. Keying isolates by 5-field `StateIdentity` ensures
 * zero state loss when a message transitions from `streaming` to `completed`.
 */
export function getSharedSandboxClient(): SandboxWorkerClient {
  if (!sharedClient) {
    sharedClient = new SandboxWorkerClient({
      maxWorkers: 2,
      maxActiveIsolatesPerWorker: 16,
      maxCumulativeIsolatesBeforeRecycle: 40,
      workerWatchdogMs: 800,
    });
  }
  return sharedClient;
}
