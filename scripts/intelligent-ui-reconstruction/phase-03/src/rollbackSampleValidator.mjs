/**
 * Pure, deterministic rollback receipt validator & series summarizer for Phase 03
 * P2-01 performance acceptance benchmarks.
 *
 * Intentionally contains ZERO `node:*` imports so it can be imported directly in:
 * - Node.js benchmark & mutation test suites
 * - Browser ESM contexts (e.g. Chromium `page.evaluate` or static ESM serving)
 */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidNonNegativeFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function roundMsOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Number(value.toFixed(4))
    : null;
}

function safeJsonStringify(value) {
  try {
    return { ok: true, json: JSON.stringify(value) };
  } catch {
    return { ok: false, json: undefined };
  }
}

export function computeQuantiles(rawSamples) {
  const valid = (Array.isArray(rawSamples) ? rawSamples : []).filter((v) =>
    isValidNonNegativeFiniteNumber(v),
  );
  const sorted = [...valid].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return { min: null, p50: null, p95: null, p99: null, max: null, mean: null };
  }
  const pick = (q) => {
    const pos = Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1));
    return Number(sorted[pos].toFixed(4));
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    min: Number(sorted[0].toFixed(4)),
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: Number(sorted[n - 1].toFixed(4)),
    mean: Number((sum / n).toFixed(4)),
  };
}

/**
 * Strictly validates a single rollback event receipt without any `?? 0` coercion.
 *
 * @param {object} params
 * @param {number} params.sampleIndex
 * @param {'normal_exception' | 'cpu_timeout'} params.kind
 * @param {unknown} params.receipt
 * @param {Record<string, unknown>} params.preHealthyStateSnapshot
 * @param {Record<string, unknown> | null | undefined} [params.postObservedStateSnapshot]
 * @param {number} [params.configuredCpuTimeSliceMs=150]
 */
export function validateSingleRollbackSample(params) {
  const {
    sampleIndex,
    kind,
    receipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot,
    configuredCpuTimeSliceMs = 150,
  } = params ?? {};

  const failureReasons = [];

  if (!isPlainObject(receipt)) {
    failureReasons.push('RECEIPT_NOT_PLAIN_OBJECT');
    return {
      valid: false,
      sampleIndex,
      rollbackRecoveryMs: null,
      executionElapsedMs: null,
      userPerceivedTotalMs: null,
      isExactZeroMsValidSample: false,
      failureReasons,
      rawReceipt: receipt,
    };
  }

  // 2. Status must be strictly ROLLED_BACK
  if (receipt.status !== 'ROLLED_BACK') {
    failureReasons.push(`STATUS_NOT_ROLLED_BACK:${String(receipt.status)}`);
  }

  // 3. Diagnostics must be a non-empty array
  const hasDiagnosticsArray =
    Array.isArray(receipt.diagnostics) && receipt.diagnostics.length > 0;
  if (!hasDiagnosticsArray) {
    failureReasons.push('DIAGNOSTICS_EMPTY_OR_INVALID');
  }

  // 4. Expected failure branch & diagnostic match
  const diagnostics = hasDiagnosticsArray ? receipt.diagnostics : [];
  if (kind === 'normal_exception') {
    const matched = diagnostics.some(
      (d) =>
        d !== null &&
        typeof d === 'object' &&
        d.errorCode === 'IUI-RT-EXEC-004' &&
        d.category === 'PROGRAM_EXECUTION_ERROR',
    );
    if (!matched) {
      failureReasons.push(
        'EXPECTED_DIAGNOSTIC_MISSING:IUI-RT-EXEC-004/PROGRAM_EXECUTION_ERROR',
      );
    }
  } else if (kind === 'cpu_timeout') {
    const matched = diagnostics.some(
      (d) =>
        d !== null &&
        typeof d === 'object' &&
        d.errorCode === 'IUI-RT-CPU-008' &&
        d.category === 'CPU_TIMEOUT',
    );
    if (!matched) {
      failureReasons.push(
        'EXPECTED_DIAGNOSTIC_MISSING:IUI-RT-CPU-008/CPU_TIMEOUT',
      );
    }
    const minCpuWaitMs = configuredCpuTimeSliceMs * 0.75;
    if (
      typeof receipt.executionElapsedMs !== 'number' ||
      !Number.isFinite(receipt.executionElapsedMs) ||
      receipt.executionElapsedMs < minCpuWaitMs
    ) {
      failureReasons.push(
        `CPU_TIMEOUT_EXECUTION_TOO_SHORT:actual=${String(receipt.executionElapsedMs)},min=${minCpuWaitMs}`,
      );
    }
  } else {
    failureReasons.push(`UNKNOWN_ROLLBACK_SAMPLE_KIND:${String(kind)}`);
  }

  // 5. rollbackRecoveryMs must be present, numeric, finite, and >= 0 (0 is genuinely valid!)
  const rawRollbackMs = receipt.rollbackRecoveryMs;
  if (rawRollbackMs === null || rawRollbackMs === undefined) {
    failureReasons.push('ROLLBACK_METRIC_MISSING');
  } else if (typeof rawRollbackMs !== 'number') {
    failureReasons.push(`ROLLBACK_METRIC_INVALID_TYPE:${typeof rawRollbackMs}`);
  } else if (!Number.isFinite(rawRollbackMs)) {
    failureReasons.push(`ROLLBACK_METRIC_NON_FINITE:${String(rawRollbackMs)}`);
  } else if (rawRollbackMs < 0) {
    failureReasons.push(`ROLLBACK_METRIC_NEGATIVE:${String(rawRollbackMs)}`);
  }

  // 6. Healthy state consistency before vs after rollback (plus optional post-rollback probe)
  const preValid = isPlainObject(preHealthyStateSnapshot);
  const preSerialized = preValid
    ? safeJsonStringify(preHealthyStateSnapshot)
    : { ok: false, json: undefined };
  if (!preValid || !preSerialized.ok) {
    failureReasons.push('PRE_HEALTHY_STATE_SNAPSHOT_INVALID');
  }

  const hasOutputObject =
    receipt.output !== null &&
    typeof receipt.output === 'object' &&
    !Array.isArray(receipt.output);
  if (!hasOutputObject) {
    failureReasons.push('RECEIPT_OUTPUT_MISSING_OR_INVALID');
  } else if (preSerialized.ok) {
    const committedSerialized = safeJsonStringify(
      receipt.output.committedStateSnapshot,
    );
    if (!committedSerialized.ok || committedSerialized.json !== preSerialized.json) {
      failureReasons.push('COMMITTED_STATE_SNAPSHOT_MISMATCH');
    }
  }

  if (postObservedStateSnapshot !== undefined && preSerialized.ok) {
    const postSerialized = safeJsonStringify(postObservedStateSnapshot);
    if (!postSerialized.ok || postSerialized.json !== preSerialized.json) {
      failureReasons.push('POST_OBSERVED_STATE_MISMATCH');
    }
  }

  const valid = failureReasons.length === 0;
  return {
    valid,
    sampleIndex,
    rollbackRecoveryMs: valid ? Number(rawRollbackMs.toFixed(4)) : null,
    executionElapsedMs: roundMsOrNull(receipt.executionElapsedMs),
    userPerceivedTotalMs: roundMsOrNull(receipt.userPerceivedTotalMs),
    isExactZeroMsValidSample: valid && rawRollbackMs === 0,
    failureReasons,
    rawReceipt: receipt,
  };
}

/**
 * Summarizes a series of validated rollback records without dropping failures or
 * substituting 0 for invalid/missing metrics.
 *
 * @param {Array<ReturnType<typeof validateSingleRollbackSample>>} validatedRecords
 * @param {object} [options]
 * @param {string} [options.startTrigger]
 * @param {string} [options.endTrigger]
 * @param {number} [options.warmupCount]
 * @param {number} [options.frozenTargetMaxMs=15]
 */
export function summarizeValidatedRollbackSeries(
  validatedRecords,
  { startTrigger, endTrigger, warmupCount, frozenTargetMaxMs = 15 } = {},
) {
  const records = Array.isArray(validatedRecords) ? validatedRecords : [];
  const validSamplesMs = [];
  const rawSamplesMs = [];
  const invalidSamples = [];
  let exactZeroMsValidSampleCount = 0;
  let missingRollbackMetricCount = 0;

  for (const record of records) {
    const rawMetric = record?.rawReceipt?.rollbackRecoveryMs;
    if (!isValidNonNegativeFiniteNumber(rawMetric)) {
      missingRollbackMetricCount += 1;
    }

    const isUsableValid =
      Boolean(record) &&
      record.valid === true &&
      isValidNonNegativeFiniteNumber(record.rollbackRecoveryMs);

    if (isUsableValid) {
      validSamplesMs.push(record.rollbackRecoveryMs);
      rawSamplesMs.push(record.rollbackRecoveryMs);
      if (record.isExactZeroMsValidSample === true || record.rollbackRecoveryMs === 0) {
        exactZeroMsValidSampleCount += 1;
      }
    } else {
      rawSamplesMs.push(null);
      invalidSamples.push({
        sampleIndex: record?.sampleIndex ?? null,
        failureReasons: Array.isArray(record?.failureReasons)
          ? [...record.failureReasons]
          : ['INVALID_RECORD_SHAPE'],
        rawReceipt: record?.rawReceipt ?? null,
      });
    }
  }

  const sampleCount = records.length;
  const validSampleCount = validSamplesMs.length;
  const failureCount = invalidSamples.length;
  const stats = computeQuantiles(validSamplesMs);
  const gatePassed =
    failureCount === 0 &&
    validSampleCount === sampleCount &&
    validSampleCount > 0 &&
    stats.max !== null &&
    stats.max < frozenTargetMaxMs &&
    stats.p95 !== null &&
    stats.p95 < frozenTargetMaxMs;

  return {
    startTrigger,
    endTrigger,
    sampleCount,
    validSampleCount,
    warmupCount,
    failureCount,
    exactZeroMsValidSampleCount,
    missingRollbackMetricCount,
    frozenTargetMaxMs,
    gatePassed,
    ...stats,
    invalidSamples,
    rawSamplesMs,
  };
}
