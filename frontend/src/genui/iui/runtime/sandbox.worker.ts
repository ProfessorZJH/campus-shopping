import {
  buildPatchEnvelope,
  createRuntimeError,
  createStateIdentity,
  type AsyncResourcePatch,
  type EventDispatch,
  type PatchDeliveryMode,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeError,
  type RuntimeLimits,
  type StateIdentity,
} from '../protocol/index.ts';
import {
  QuickJsSandboxHost,
  type IsolateStateCheckpoint,
  type SandboxResult,
} from './quickjsSandbox.ts';

export type WorkerRequest =
  | { id: number; type: 'init'; limits?: RuntimeLimits }
  | { id: number; type: 'ping' }
  | {
      id: number;
      type: 'loadProgram';
      update: ProgramUpdate;
      limits?: RuntimeLimits;
      deliveryMode?: PatchDeliveryMode;
    }
  | { id: number; type: 'dispatchEvent'; dispatch: EventDispatch; deliveryMode?: PatchDeliveryMode }
  | {
      id: number;
      type: 'patchAsyncResource';
      patch: AsyncResourcePatch;
      deliveryMode?: PatchDeliveryMode;
    }
  | {
      id: number;
      type: 'setAuthority';
      identity: StateIdentity;
      authority: Record<string, unknown>;
      deliveryMode?: PatchDeliveryMode;
    }
  | { id: number; type: 'requestSnapshot'; identity: StateIdentity }
  | { id: number; type: 'getState'; identity: StateIdentity }
  | { id: number; type: 'exportCheckpoint'; identity: StateIdentity }
  | {
      id: number;
      type: 'restoreCheckpoint';
      checkpoint: IsolateStateCheckpoint;
      program: ProgramUpdate;
      limits?: RuntimeLimits;
      minRenderSequence?: number;
      deliveryMode?: PatchDeliveryMode;
    }
  | { id: number; type: 'hibernate'; identity: StateIdentity }
  | { id: number; type: 'dispose'; identity: StateIdentity };

export type WorkerResponse =
  | {
      id: number;
      ok: true;
      data: unknown;
      workerStats?: { activeIsolates: number; cumulativeIsolates: number };
    }
  | {
      id: number;
      ok: false;
      error: RuntimeError;
      workerStats?: { activeIsolates: number; cumulativeIsolates: number };
    };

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
        // Explicit Tier-0 pure read-only capability only (default-deny for all else)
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
    const workerStats = {
      activeIsolates: host.activeIsolateCount,
      cumulativeIsolates: host.cumulativeIsolatesCreated,
    };
    switch (req.type) {
      case 'init': {
        reply({ id: req.id, ok: true, data: { ready: true }, workerStats });
        break;
      }
      case 'ping': {
        reply({ id: req.id, ok: true, data: { ok: true, ts: Date.now() }, workerStats });
        break;
      }
      case 'loadProgram': {
        const res: SandboxResult<RenderInstruction> = host.loadProgram(req.update, req.limits);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        if (res.ok) {
          const data = req.deliveryMode === 'patch' ? buildPatchEnvelope(res.value) : res.value;
          reply({ id: req.id, ok: true, data, workerStats: updatedStats });
        } else {
          reply({ id: req.id, ok: false, error: res.error, workerStats: updatedStats });
        }
        break;
      }
      case 'dispatchEvent': {
        const res = host.dispatchEvent(req.dispatch);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        if (res.ok) {
          const data = req.deliveryMode === 'patch' ? buildPatchEnvelope(res.value) : res.value;
          reply({ id: req.id, ok: true, data, workerStats: updatedStats });
        } else {
          reply({ id: req.id, ok: false, error: res.error, workerStats: updatedStats });
        }
        break;
      }
      case 'patchAsyncResource': {
        const res = host.patchAsyncResource(req.patch);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        if (res.ok) {
          const data =
            res.value && req.deliveryMode === 'patch' ? buildPatchEnvelope(res.value) : res.value;
          reply({ id: req.id, ok: true, data, workerStats: updatedStats });
        } else {
          reply({ id: req.id, ok: false, error: res.error, workerStats: updatedStats });
        }
        break;
      }
      case 'setAuthority': {
        const res = host.setAuthority(req.identity, req.authority);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        if (res.ok) {
          const data =
            res.value && req.deliveryMode === 'patch' ? buildPatchEnvelope(res.value) : res.value;
          reply({ id: req.id, ok: true, data, workerStats: updatedStats });
        } else {
          reply({ id: req.id, ok: false, error: res.error, workerStats: updatedStats });
        }
        break;
      }
      case 'requestSnapshot': {
        const res = host.getSnapshotEnvelope(req.identity);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        if (res.ok) reply({ id: req.id, ok: true, data: res.value, workerStats: updatedStats });
        else reply({ id: req.id, ok: false, error: res.error, workerStats: updatedStats });
        break;
      }
      case 'getState': {
        reply({ id: req.id, ok: true, data: host.getStateSnapshot(req.identity), workerStats });
        break;
      }
      case 'exportCheckpoint': {
        reply({ id: req.id, ok: true, data: host.exportCheckpoint(req.identity), workerStats });
        break;
      }
      case 'restoreCheckpoint': {
        const res = host.restoreFromCheckpoint(req.checkpoint, req.program, req.limits, {
          minRenderSequence: req.minRenderSequence,
        });
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        if (res.ok) {
          const data =
            req.deliveryMode === 'patch'
              ? buildPatchEnvelope(res.value, { forceSnapshot: true })
              : res.value;
          reply({ id: req.id, ok: true, data, workerStats: updatedStats });
        } else {
          reply({ id: req.id, ok: false, error: res.error, workerStats: updatedStats });
        }
        break;
      }
      case 'hibernate': {
        const cp = host.hibernate(req.identity);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        reply({ id: req.id, ok: true, data: cp, workerStats: updatedStats });
        break;
      }
      case 'dispose': {
        const disposed = host.dispose(req.identity);
        const updatedStats = {
          activeIsolates: host.activeIsolateCount,
          cumulativeIsolates: host.cumulativeIsolatesCreated,
        };
        reply({ id: req.id, ok: true, data: disposed, workerStats: updatedStats });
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
