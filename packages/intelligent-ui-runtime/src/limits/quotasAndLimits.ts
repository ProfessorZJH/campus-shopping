/**
 * Phase 03 Frozen VM Quotas, External Watchdog Thresholds & Cross-Boundary Structural Limits.
 *
 * Epistemic Attribution:
 * - [OPENAI_PUBLIC_FACT]: Client runtime executes model-generated code in a secure sandbox with restricted APIs.
 * - [ENGINEERING_INFERENCE]: Untrusted model code requires hard memory, stack, CPU time-slice, and payload bounds
 *   plus an out-of-VM watchdog so wedged execution cannot freeze the host UI.
 * - [PROJECT_DECISION]: Frozen quotas (`<= 16 MiB` QuickJS VM heap, `<= 512 KiB` JS call stack,
 *   `<= 150 ms` single-execution CPU slice, `< 15 ms` normal rollback target, max UI depth `<= 18`).
 */

export const MAX_FROZEN_VM_MEMORY_BYTES = 16 * 1024 * 1024; // 16 MiB (16,777,216 B)
export const MAX_FROZEN_VM_STACK_BYTES = 512 * 1024; // 512 KiB (524,288 B)
/**
 * Safe Emscripten linear-memory shadow stack cap (`256 KiB <= 512 KiB` frozen ceiling) so QuickJS-NG's
 * C `js_check_stack_overflow` fires cleanly inside QuickJS BEFORE the host V8 WebAssembly native
 * execution stack overflows mid-C-frame.
 */
export const SAFE_WASM_SHADOW_STACK_BYTES = 256 * 1024; // 256 KiB (262,144 B <= 512 KiB)
export const MAX_FROZEN_CPU_SLICE_MS = 150; // <= 150 ms
export const NORMAL_ROLLBACK_TARGET_MS = 15; // < 15 ms
export const DEFAULT_MAX_UI_DEPTH = 18; // <= 18

export interface RuntimeQuotaConfig {
  /** QuickJS VM internal heap limit (`runtime.setMemoryLimit`), <= 16 MiB. */
  readonly vmMemoryLimitBytes: number;
  /** QuickJS VM maximum JS call stack size (`runtime.setMaxStackSize`), <= 512 KiB. */
  readonly vmMaxStackSizeBytes: number;
  /** Per-evaluation / per-event CPU wall-clock budget enforced by VM interrupt handler, <= 150 ms. */
  readonly cpuTimeSliceMs: number;
  /** Independent external host watchdog timeout before terminating & recreating a wedged Worker. */
  readonly hostWatchdogTimeoutMs: number;
  /** Optional deterministic interrupt poll cap for fault-injection & deterministic tests (0 = disabled). */
  readonly maxInterruptPollsPerEval: number;
}

export const DEFAULT_RUNTIME_QUOTAS: RuntimeQuotaConfig = Object.freeze({
  vmMemoryLimitBytes: MAX_FROZEN_VM_MEMORY_BYTES,
  vmMaxStackSizeBytes: SAFE_WASM_SHADOW_STACK_BYTES,
  cpuTimeSliceMs: MAX_FROZEN_CPU_SLICE_MS,
  hostWatchdogTimeoutMs: 600,
  maxInterruptPollsPerEval: 0,
});

export interface RuntimeBoundaryLimits {
  readonly maxUiDepth: number;
  readonly maxDynamicSubtreeNodes: number;
  readonly maxInputObjectDepth: number;
  readonly maxArrayLength: number;
  readonly maxStringLength: number;
  readonly maxObjectKeys: number;
  readonly maxTotalObjectsPerValue: number;
  readonly maxSingleMessageBytes: number;
  readonly maxEvaluationOutputBytes: number;
}

export const DEFAULT_BOUNDARY_LIMITS: RuntimeBoundaryLimits = Object.freeze({
  maxUiDepth: DEFAULT_MAX_UI_DEPTH,
  maxDynamicSubtreeNodes: 512,
  maxInputObjectDepth: 16,
  maxArrayLength: 256,
  maxStringLength: 16384,
  maxObjectKeys: 128,
  maxTotalObjectsPerValue: 2048,
  maxSingleMessageBytes: 524288,
  maxEvaluationOutputBytes: 524288,
});

export function normalizeRuntimeQuotas(partial?: Partial<RuntimeQuotaConfig>): RuntimeQuotaConfig {
  const vmMemoryLimitBytes = partial?.vmMemoryLimitBytes ?? DEFAULT_RUNTIME_QUOTAS.vmMemoryLimitBytes;
  const vmMaxStackSizeBytes = partial?.vmMaxStackSizeBytes ?? DEFAULT_RUNTIME_QUOTAS.vmMaxStackSizeBytes;
  const cpuTimeSliceMs = partial?.cpuTimeSliceMs ?? DEFAULT_RUNTIME_QUOTAS.cpuTimeSliceMs;
  const hostWatchdogTimeoutMs =
    partial?.hostWatchdogTimeoutMs ?? DEFAULT_RUNTIME_QUOTAS.hostWatchdogTimeoutMs;
  const maxInterruptPollsPerEval =
    partial?.maxInterruptPollsPerEval ?? DEFAULT_RUNTIME_QUOTAS.maxInterruptPollsPerEval;

  if (
    !Number.isInteger(vmMemoryLimitBytes) ||
    vmMemoryLimitBytes <= 65536 ||
    vmMemoryLimitBytes > MAX_FROZEN_VM_MEMORY_BYTES
  ) {
    throw new RangeError(
      `Invalid vmMemoryLimitBytes=${String(vmMemoryLimitBytes)}: must be an integer in (64KiB, 16MiB]`,
    );
  }
  if (
    !Number.isInteger(vmMaxStackSizeBytes) ||
    vmMaxStackSizeBytes <= 16384 ||
    vmMaxStackSizeBytes > MAX_FROZEN_VM_STACK_BYTES
  ) {
    throw new RangeError(
      `Invalid vmMaxStackSizeBytes=${String(vmMaxStackSizeBytes)}: must be an integer in (16KiB, 512KiB]`,
    );
  }
  if (
    typeof cpuTimeSliceMs !== 'number' ||
    !Number.isFinite(cpuTimeSliceMs) ||
    cpuTimeSliceMs <= 0 ||
    cpuTimeSliceMs > MAX_FROZEN_CPU_SLICE_MS
  ) {
    throw new RangeError(
      `Invalid cpuTimeSliceMs=${String(cpuTimeSliceMs)}: must be in (0, ${MAX_FROZEN_CPU_SLICE_MS}ms]`,
    );
  }
  if (
    typeof hostWatchdogTimeoutMs !== 'number' ||
    !Number.isFinite(hostWatchdogTimeoutMs) ||
    hostWatchdogTimeoutMs < cpuTimeSliceMs
  ) {
    throw new RangeError(
      `Invalid hostWatchdogTimeoutMs=${String(hostWatchdogTimeoutMs)}: must be finite and >= cpuTimeSliceMs`,
    );
  }
  return Object.freeze({
    vmMemoryLimitBytes,
    vmMaxStackSizeBytes,
    cpuTimeSliceMs,
    hostWatchdogTimeoutMs,
    maxInterruptPollsPerEval,
  });
}

export function normalizeBoundaryLimits(
  partial?: Partial<RuntimeBoundaryLimits>,
): RuntimeBoundaryLimits {
  const maxUiDepth = partial?.maxUiDepth ?? DEFAULT_BOUNDARY_LIMITS.maxUiDepth;
  if (!Number.isInteger(maxUiDepth) || maxUiDepth < 1 || maxUiDepth > DEFAULT_MAX_UI_DEPTH) {
    throw new RangeError(
      `Invalid maxUiDepth=${String(maxUiDepth)}: must be an integer in [1, ${DEFAULT_MAX_UI_DEPTH}]`,
    );
  }
  return Object.freeze({
    maxUiDepth,
    maxDynamicSubtreeNodes:
      partial?.maxDynamicSubtreeNodes ?? DEFAULT_BOUNDARY_LIMITS.maxDynamicSubtreeNodes,
    maxInputObjectDepth:
      partial?.maxInputObjectDepth ?? DEFAULT_BOUNDARY_LIMITS.maxInputObjectDepth,
    maxArrayLength: partial?.maxArrayLength ?? DEFAULT_BOUNDARY_LIMITS.maxArrayLength,
    maxStringLength: partial?.maxStringLength ?? DEFAULT_BOUNDARY_LIMITS.maxStringLength,
    maxObjectKeys: partial?.maxObjectKeys ?? DEFAULT_BOUNDARY_LIMITS.maxObjectKeys,
    maxTotalObjectsPerValue:
      partial?.maxTotalObjectsPerValue ?? DEFAULT_BOUNDARY_LIMITS.maxTotalObjectsPerValue,
    maxSingleMessageBytes:
      partial?.maxSingleMessageBytes ?? DEFAULT_BOUNDARY_LIMITS.maxSingleMessageBytes,
    maxEvaluationOutputBytes:
      partial?.maxEvaluationOutputBytes ?? DEFAULT_BOUNDARY_LIMITS.maxEvaluationOutputBytes,
  });
}

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface BoundaryValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
  readonly path?: string;
}

/**
 * Validates any cross-boundary JSON payload (host -> worker input or worker -> host output)
 * for structural safety, depth, array length, string length, object count, finite numbers,
 * and zero non-plain / executable / DOM / prototype-polluting references.
 */
export function validateStructuredBoundaryValue(
  rootValue: unknown,
  limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS,
  options: { readonly allowUndefinedRoot?: boolean; readonly label?: string } = {},
): BoundaryValidationResult {
  if (rootValue === undefined && options.allowUndefinedRoot) {
    return { valid: true };
  }
  let objectCount = 0;
  const activeStack = new Set<object>();

  const walk = (val: unknown, depth: number, path: string): BoundaryValidationResult => {
    if (val === null || typeof val === 'boolean') {
      return { valid: true };
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        return {
          valid: false,
          reason: `Non-finite number (${String(val)}) rejected across boundary`,
          path,
        };
      }
      return { valid: true };
    }
    if (typeof val === 'string') {
      if (val.length > limits.maxStringLength) {
        return {
          valid: false,
          reason: `String length ${val.length} exceeds maxStringLength ${limits.maxStringLength}`,
          path,
        };
      }
      return { valid: true };
    }
    if (typeof val !== 'object') {
      return {
        valid: false,
        reason: `Disallowed non-JSON value of type "${typeof val}" across boundary`,
        path,
      };
    }

    if (depth > limits.maxInputObjectDepth) {
      return {
        valid: false,
        reason: `Object nesting depth ${depth} exceeds maxInputObjectDepth ${limits.maxInputObjectDepth}`,
        path,
      };
    }
    if (activeStack.has(val)) {
      return {
        valid: false,
        reason: 'Circular reference rejected across boundary',
        path,
      };
    }

    objectCount += 1;
    if (objectCount > limits.maxTotalObjectsPerValue) {
      return {
        valid: false,
        reason: `Object count ${objectCount} exceeds maxTotalObjectsPerValue ${limits.maxTotalObjectsPerValue}`,
        path,
      };
    }

    if (Array.isArray(val)) {
      if (val.length > limits.maxArrayLength) {
        return {
          valid: false,
          reason: `Array length ${val.length} exceeds maxArrayLength ${limits.maxArrayLength}`,
          path,
        };
      }
      activeStack.add(val);
      for (let i = 0; i < val.length; i += 1) {
        const elem = val[i];
        if (elem === undefined) {
          activeStack.delete(val);
          return {
            valid: false,
            reason: 'Undefined array element rejected across boundary',
            path: `${path}[${i}]`,
          };
        }
        const sub = walk(elem, depth + 1, `${path}[${i}]`);
        if (!sub.valid) {
          activeStack.delete(val);
          return sub;
        }
      }
      activeStack.delete(val);
      return { valid: true };
    }

    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) {
      return {
        valid: false,
        reason: 'Non-plain host class/DOM/TypedArray instance rejected across boundary',
        path,
      };
    }

    const ownSymbols = Object.getOwnPropertySymbols(val);
    if (ownSymbols.length > 0) {
      return {
        valid: false,
        reason: 'Symbol-keyed object properties rejected across boundary',
        path,
      };
    }

    const ownNames = Object.getOwnPropertyNames(val);
    if (ownNames.length > limits.maxObjectKeys) {
      return {
        valid: false,
        reason: `Object key count ${ownNames.length} exceeds maxObjectKeys ${limits.maxObjectKeys}`,
        path,
      };
    }

    activeStack.add(val);
    const rec = val as Record<string, unknown>;
    for (let i = 0; i < ownNames.length; i += 1) {
      const k = ownNames[i];
      if (FORBIDDEN_PROTOTYPE_KEYS.has(k)) {
        activeStack.delete(val);
        return {
          valid: false,
          reason: `Forbidden prototype-pollution key "${k}" rejected across boundary`,
          path: `${path}.${k}`,
        };
      }
      const desc = Object.getOwnPropertyDescriptor(rec, k);
      if (desc && (desc.get || desc.set)) {
        activeStack.delete(val);
        return {
          valid: false,
          reason: `Accessor getter/setter property "${k}" rejected across boundary`,
          path: `${path}.${k}`,
        };
      }
      const propVal = rec[k];
      if (propVal === undefined) continue;
      const sub = walk(propVal, depth + 1, `${path}.${k}`);
      if (!sub.valid) {
        activeStack.delete(val);
        return sub;
      }
    }
    activeStack.delete(val);
    return { valid: true };
  };

  return walk(rootValue, 0, options.label ?? '$');
}

export function estimateUtf8Bytes(jsonText: string): number {
  let bytes = 0;
  for (let i = 0; i < jsonText.length; i += 1) {
    const code = jsonText.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < jsonText.length) {
      const next = jsonText.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function deepCloneAndFreezeJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const out = value.map((item) => deepCloneAndFreezeJson(item));
    return Object.freeze(out) as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) continue;
    const v = src[key];
    if (v !== undefined) {
      out[key] = deepCloneAndFreezeJson(v);
    }
  }
  return Object.freeze(out) as T;
}
