import {
  createRuntimeError,
  createStateIdentity,
  type AsyncResourcePatch,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeError,
  type RuntimeLimits,
  type StateIdentity,
} from '../../protocol/index.ts';
import { QuickJsSandboxHost, type SandboxResult } from './quickjsSandbox.ts';

export type WorkerRequest =
  | { id: number; type: 'init'; limits?: RuntimeLimits }
  | { id: number; type: 'loadProgram'; update: ProgramUpdate; limits?: RuntimeLimits }
  | { id: number; type: 'dispatchEvent'; dispatch: EventDispatch }
  | { id: number; type: 'patchAsyncResource'; patch: AsyncResourcePatch }
  | { id: number; type: 'getState'; identity: StateIdentity }
  | { id: number; type: 'dispose'; identity: StateIdentity };

export type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: RuntimeError };

const WORKER_SYS_IDENTITY = createStateIdentity({
  conversationId: 'system',
  messageId: 'sandbox-worker',
  instanceId: 'worker-1',
});

let hostPromise: Promise<QuickJsSandboxHost> | null = null;

async function ensureHost(limits?: RuntimeLimits): Promise<QuickJsSandboxHost> {
  if (!hostPromise) {
    hostPromise = QuickJsSandboxHost.create(limits)
      .then((host) => {
        // Only explicit Tier-0 pure read-only capability is registered (default-deny for all else)
        host.registerCapability('formatCny', (args) => {
          const amount = typeof args === 'number' ? args : Number(args ?? 0);
          return Number.isFinite(amount) ? `¥${amount.toFixed(2)}` : '¥0.00';
        });
        return host;
      })
      .catch((err) => {
        hostPromise = null;
        throw err;
      });
  }
  return hostPromise;
}

function reply(res: WorkerResponse): void {
  self.postMessage(res);
}

self.addEventListener('message', async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    const host = await ensureHost(req.type === 'init' ? req.limits : undefined);
    switch (req.type) {
      case 'init': {
        reply({ id: req.id, ok: true, data: { ready: true } });
        break;
      }
      case 'loadProgram': {
        const res: SandboxResult<RenderInstruction> = host.loadProgram(req.update, req.limits);
        if (res.ok) reply({ id: req.id, ok: true, data: res.value });
        else reply({ id: req.id, ok: false, error: res.error });
        break;
      }
      case 'dispatchEvent': {
        const res = host.dispatchEvent(req.dispatch);
        if (res.ok) reply({ id: req.id, ok: true, data: res.value });
        else reply({ id: req.id, ok: false, error: res.error });
        break;
      }
      case 'patchAsyncResource': {
        const res = host.patchAsyncResource(req.patch);
        if (res.ok) reply({ id: req.id, ok: true, data: res.value });
        else reply({ id: req.id, ok: false, error: res.error });
        break;
      }
      case 'getState': {
        reply({ id: req.id, ok: true, data: host.getStateSnapshot(req.identity) });
        break;
      }
      case 'dispose': {
        reply({ id: req.id, ok: true, data: host.dispose(req.identity) });
        break;
      }
    }
  } catch (err) {
    reply({
      id: req.id,
      ok: false,
      error: createRuntimeError({
        identity: WORKER_SYS_IDENTITY,
        errorCode: 'RUNTIME_ERROR',
        message: err instanceof Error ? err.message : String(err),
      }),
    });
  }
});
