import type {
  AsyncResourcePatch,
  EventDispatch,
  ProgramUpdate,
  RenderInstruction,
  RuntimeLimits,
  SandboxError,
} from '../shared/protocol.ts';
import { QuickJsSandboxHost, type SandboxResult } from './quickjsSandbox.ts';

export type WorkerRequest =
  | { id: number; type: 'init'; limits?: RuntimeLimits }
  | { id: number; type: 'loadProgram'; update: ProgramUpdate; limits?: RuntimeLimits }
  | { id: number; type: 'dispatchEvent'; dispatch: EventDispatch }
  | { id: number; type: 'patchAsyncResource'; patch: AsyncResourcePatch }
  | { id: number; type: 'getState'; messageId: string }
  | { id: number; type: 'disposeMessage'; messageId: string }
  | { id: number; type: 'evalSecurityProbe'; messageId: string; code: string; limits?: RuntimeLimits };

export type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: SandboxError };

let hostPromise: Promise<QuickJsSandboxHost> | null = null;

async function ensureHost(limits?: RuntimeLimits): Promise<QuickJsSandboxHost> {
  if (!hostPromise) {
    hostPromise = QuickJsSandboxHost.create(limits)
      .then((host) => {
        // Register ONLY explicitly allowed read-only experiment capabilities (default-deny for everything else)
        host.registerCapability('formatCny', (args) => {
          const amount = typeof args === 'number' ? args : Number(args ?? 0);
          if (!Number.isFinite(amount)) return '¥0.00';
          return `¥${amount.toFixed(2)}`;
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
        reply({ id: req.id, ok: true, data: host.getMessageState(req.messageId) });
        break;
      }
      case 'disposeMessage': {
        reply({ id: req.id, ok: true, data: host.disposeMessage(req.messageId) });
        break;
      }
      case 'evalSecurityProbe': {
        const res = host.evalRawForSecurityTest(req.messageId, req.code, req.limits);
        if (res.ok) reply({ id: req.id, ok: true, data: res.value });
        else reply({ id: req.id, ok: false, error: res.error });
        break;
      }
    }
  } catch (err) {
    reply({
      id: req.id,
      ok: false,
      error: {
        code: 'RUNTIME_ERROR',
        message: err instanceof Error ? err.message : String(err),
        messageId: 'worker',
      },
    });
  }
});
