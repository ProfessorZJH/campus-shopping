/**
 * Longest Increasing Subsequence (LIS) Solver for Minimal Keyed Sibling Moves (Phase 04 Section 6).
 *
 * Algorithm Contract (Section 19):
 *   - Input: `sequence: readonly number[]` representing old child indices (`>= 0`) of retained,
 *     type-compatible keyed children in their target new-list order (entries `< 0` represent newly
 *     inserted items and are excluded from the increasing subsequence).
 *   - Output: `readonly number[]` of strictly increasing positions `[p_0, p_1, ..., p_{L-1}]` into
 *     `sequence` such that `0 <= sequence[p_0] < sequence[p_1] < ... < sequence[p_{L-1}]` and `L` is
 *     the maximum achievable subsequence length across all valid strictly increasing subsequences.
 *   - Complexity:
 *       Time:  O(k log k) worst-case, where k = sequence.length (binary search over active tails).
 *       Space: O(k) auxiliary `Int32Array` buffers (`tails` and `predecessors`).
 *   - Invariants:
 *       1. After processing prefix `0..i`, `tails[len - 1]` stores the index `idx <= i` of the
 *          smallest end value `sequence[idx]` among all strictly increasing subsequences of length `len`.
 *       2. `sequence[tails[0]] < sequence[tails[1]] < ... < sequence[tails[activeLen - 1]]` is strictly
 *          increasing at every step, making lower-bound binary search exact.
 *       3. Reconstructing backwards from `tails[activeLen - 1]` via `predecessors` yields a valid
 *          strictly increasing subsequence of maximal length `L = activeLen`.
 *       4. Keeping the `L` LIS elements stationary as anchors and moving only the remaining
 *          `retainedCount - L` retained elements achieves the information-theoretic minimum number
 *          of sibling moves (`moveCount === retainedCount - LISLength`).
 *   - Failure Conditions:
 *       Non-finite or NaN entries throw a `TypeError` rather than silently corrupting order.
 *   - Recovery:
 *       Caller validates child index maps prior to LIS; an empty or all-new (`< 0`) input safely
 *       returns a frozen empty array `[]` (`L = 0`).
 *   - Applicability Boundary:
 *       Applies to retained compatible sibling sequences under a single parent container; cross-parent
 *       reparenting is intentionally forbidden by hierarchical `ScopedNodeId` isolation.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

const EMPTY_INDICES: readonly number[] = [];

export function computeLongestIncreasingSubsequence(
  sequence: readonly number[],
): readonly number[] {
  const n = sequence.length;
  if (n === 0) {
    return EMPTY_INDICES;
  }

  const predecessors = new Int32Array(n);
  const tails = new Int32Array(n);
  let activeLen = 0;

  for (let i = 0; i < n; i += 1) {
    const val = sequence[i];
    if (!Number.isFinite(val)) {
      throw new TypeError(`Invalid non-finite index ${String(val)} in LIS input at position ${i}`);
    }
    if (val < 0) {
      predecessors[i] = -1;
      continue;
    }

    if (activeLen === 0 || sequence[tails[activeLen - 1]] < val) {
      predecessors[i] = activeLen > 0 ? tails[activeLen - 1] : -1;
      tails[activeLen] = i;
      activeLen += 1;
      continue;
    }

    // Lower-bound binary search: smallest `lo` in `[0, activeLen)` with `sequence[tails[lo]] >= val`
    let lo = 0;
    let hi = activeLen - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sequence[tails[mid]] < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    if (val < sequence[tails[lo]]) {
      predecessors[i] = lo > 0 ? tails[lo - 1] : -1;
      tails[lo] = i;
    } else {
      predecessors[i] = -1;
    }
  }

  if (activeLen === 0) {
    return EMPTY_INDICES;
  }

  const result = new Array<number>(activeLen);
  let cur = tails[activeLen - 1];
  for (let k = activeLen - 1; k >= 0; k -= 1) {
    result[k] = cur;
    cur = predecessors[cur];
  }
  return result;
}
