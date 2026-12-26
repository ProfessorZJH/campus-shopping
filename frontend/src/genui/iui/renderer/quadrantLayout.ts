/**
 * Deterministic scatter/quadrant label layout & leader-line anti-crossing solver.
 * Pure TypeScript geometry with zero DOM dependency so Node 22 unit tests can verify
 * zero label-box overlap, zero label-dot overlap, and zero leader-line crossings.
 */

export interface PlotRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface LabelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface QuadrantInputPoint {
  id: string;
  label: string;
  px: number;
  py: number;
  radius?: number;
  selected?: boolean;
}

export interface PlacedQuadrantLabel {
  id: string;
  label: string;
  displayText: string;
  pointX: number;
  pointY: number;
  rawPx: number;
  rawPy: number;
  jitterOffsetX: number;
  radius: number;
  selected: boolean;
  box: LabelRect;
  anchorX: number;
  anchorY: number;
  needsLeaderLine: boolean;
  leaderFromX: number;
  leaderFromY: number;
  leaderToX: number;
  leaderToY: number;
  penalty: number;
}

export interface QuadrantSolveOptions {
  xThresholdPx?: number | null;
  yThresholdPx?: number | null;
  cornerBadgeBoxes?: LabelRect[];
  labelHeight?: number;
  labelPadX?: number;
  maxChars?: number;
  measureTextWidth?: (text: string) => number;
  leaderThresholdPx?: number;
  safeMarginPx?: number;
  jitterStepPx?: number;
}

export function estimateLabelTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80) {
      width += 11.4;
    } else if ('.,:;·!|iIl1 '.includes(ch)) {
      width += 4.0;
    } else {
      width += 6.8;
    }
  }
  return Math.ceil(width);
}

export function truncateQuadrantLabel(label: string, maxChars = 11): string {
  const trimmed = String(label || '').trim();
  if (!trimmed) return '';
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, Math.max(2, maxChars - 1)).join('')}…`;
}

export function makeRect(left: number, top: number, width: number, height: number): LabelRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

export function rectsOverlap(a: LabelRect, b: LabelRect, gap = 0): boolean {
  return (
    a.left - gap < b.right &&
    a.right + gap > b.left &&
    a.top - gap < b.bottom &&
    a.bottom + gap > b.top
  );
}

export function rectOverlapArea(a: LabelRect, b: LabelRect, gap = 0): number {
  const ox = Math.max(0, Math.min(a.right + gap, b.right) - Math.max(a.left - gap, b.left));
  const oy = Math.max(0, Math.min(a.bottom + gap, b.bottom) - Math.max(a.top - gap, b.top));
  return ox * oy;
}

export function circleIntersectsRect(
  cx: number,
  cy: number,
  r: number,
  rect: LabelRect,
  pad = 0,
): boolean {
  const closestX = Math.max(rect.left - pad, Math.min(cx, rect.right + pad));
  const closestY = Math.max(rect.top - pad, Math.min(cy, rect.bottom + pad));
  const dx = cx - closestX;
  const dy = cy - closestY;
  return dx * dx + dy * dy < r * r;
}

export function pointToSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-9) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / lenSq));
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  px: number,
  py: number,
  eps = 1e-6,
): boolean {
  return (
    px >= Math.min(ax, bx) - eps &&
    px <= Math.max(ax, bx) + eps &&
    py >= Math.min(ay, by) - eps &&
    py <= Math.max(ay, by) + eps
  );
}

export function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const eps = 1e-6;
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);

  if (
    ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
    ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
  ) {
    return true;
  }
  if (Math.abs(o1) <= eps && onSegment(ax, ay, bx, by, cx, cy, eps)) return true;
  if (Math.abs(o2) <= eps && onSegment(ax, ay, bx, by, dx, dy, eps)) return true;
  if (Math.abs(o3) <= eps && onSegment(cx, cy, dx, dy, ax, ay, eps)) return true;
  if (Math.abs(o4) <= eps && onSegment(cx, cy, dx, dy, bx, by, eps)) return true;
  return false;
}

export function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: LabelRect,
  pad = 0,
): boolean {
  const L = rect.left - pad;
  const T = rect.top - pad;
  const R = rect.right + pad;
  const B = rect.bottom + pad;

  if (
    Math.max(x1, x2) < L ||
    Math.min(x1, x2) > R ||
    Math.max(y1, y2) < T ||
    Math.min(y1, y2) > B
  ) {
    return false;
  }
  if (x1 >= L && x1 <= R && y1 >= T && y1 <= B) return true;
  if (x2 >= L && x2 <= R && y2 >= T && y2 <= B) return true;

  if (segmentsIntersect(x1, y1, x2, y2, L, T, R, T)) return true;
  if (segmentsIntersect(x1, y1, x2, y2, R, T, R, B)) return true;
  if (segmentsIntersect(x1, y1, x2, y2, R, B, L, B)) return true;
  if (segmentsIntersect(x1, y1, x2, y2, L, B, L, T)) return true;
  return false;
}

export function buildDefaultCornerBadgeBoxes(
  plotRect: PlotRect,
  badgeW = 72,
  badgeH = 22,
): LabelRect[] {
  const inset = 4;
  return [
    makeRect(plotRect.left + inset, plotRect.top + inset, badgeW, badgeH),
    makeRect(plotRect.right - inset - badgeW, plotRect.top + inset, badgeW, badgeH),
    makeRect(plotRect.left + inset, plotRect.bottom - inset - badgeH, badgeW, badgeH),
    makeRect(plotRect.right - inset - badgeW, plotRect.bottom - inset - badgeH, badgeW, badgeH),
  ];
}

interface InternalPoint {
  index: number;
  id: string;
  label: string;
  displayText: string;
  rawPx: number;
  rawPy: number;
  pointX: number;
  pointY: number;
  jitterOffsetX: number;
  radius: number;
  selected: boolean;
  boxW: number;
  boxH: number;
}

interface CandidatePlacement {
  box: LabelRect;
  anchorX: number;
  anchorY: number;
  needsLeaderLine: boolean;
  leaderFromX: number;
  leaderFromY: number;
  leaderToX: number;
  leaderToY: number;
  baseCost: number;
}

const CANDIDATE_ANGLES_DEG = [
  -90, 90, 0, 180, -35, 35, -145, 145, -60, 60, -120, 120, -20, 20, -160, 160, -75, 75, -105, 105,
  -48, 48, -132, 132,
];

const CANDIDATE_RADII_PX = [9, 17, 27, 39, 53, 69, 87, 108, 132, 158];

function applyDeterministicHorizontalJitter(
  points: QuadrantInputPoint[],
  plotRect: PlotRect,
  jitterStepPx: number,
  measureWidth: (t: string) => number,
  labelPadX: number,
  labelHeight: number,
  maxChars: number,
): InternalPoint[] {
  const prepared: InternalPoint[] = points.map((p, index) => {
    const displayText = truncateQuadrantLabel(p.label, maxChars);
    const radius = Math.max(3.5, Number(p.radius ?? (p.selected ? 6.5 : 5)));
    const rawPx = Number(p.px) || 0;
    const rawPy = Number(p.py) || 0;
    const boxW = Math.max(32, Math.ceil(measureWidth(displayText) + labelPadX * 2));
    return {
      index,
      id: String(p.id ?? `pt-${index}`),
      label: String(p.label ?? ''),
      displayText,
      rawPx,
      rawPy,
      pointX: rawPx,
      pointY: rawPy,
      jitterOffsetX: 0,
      radius,
      selected: Boolean(p.selected),
      boxW,
      boxH: labelHeight,
    };
  });

  // Group nearly identical (px, py) coordinates and apply deterministic horizontal jitter (±6px for pairs)
  const visited = new Set<number>();
  for (let i = 0; i < prepared.length; i++) {
    if (visited.has(i)) continue;
    const seed = prepared[i];
    const cluster: InternalPoint[] = [seed];
    visited.add(i);
    for (let j = i + 1; j < prepared.length; j++) {
      if (visited.has(j)) continue;
      const other = prepared[j];
      if (
        Math.abs(other.rawPx - seed.rawPx) <= 1.75 &&
        Math.abs(other.rawPy - seed.rawPy) <= 1.75
      ) {
        cluster.push(other);
        visited.add(j);
      }
    }
    if (cluster.length <= 1) continue;

    cluster.sort((a, b) => {
      if (a.selected !== b.selected) return a.selected ? -1 : 1;
      const idCmp = a.id.localeCompare(b.id);
      if (idCmp !== 0) return idCmp;
      return a.index - b.index;
    });

    const step = cluster.length === 2 ? jitterStepPx * 2 : Math.max(6, jitterStepPx * 1.4);
    const mid = (cluster.length - 1) / 2;
    for (let k = 0; k < cluster.length; k++) {
      const pt = cluster[k];
      const rawOffset = Math.round((k - mid) * step * 10) / 10;
      const minX = plotRect.left + pt.radius + 3;
      const maxX = plotRect.right - pt.radius - 3;
      const nextX = Math.max(minX, Math.min(maxX, pt.rawPx + rawOffset));
      pt.pointX = nextX;
      pt.jitterOffsetX = Math.round((nextX - pt.rawPx) * 10) / 10;
      // Keep pointY strictly equal to rawPy so Y values remain 100% honest!
      pt.pointY = pt.rawPy;
    }
  }

  // Separate distinct close neighbors on the same Y band (e.g. ¥12.00 vs ¥12.90 on narrow 390px axis)
  // while leaving identical-coordinate pairs (|rawPx diff| <= 1.75) untouched at exact ±jitterStepPx.
  const byX = [...prepared].sort((a, b) => a.pointX - b.pointX || a.index - b.index);
  for (let i = 0; i < byX.length; i++) {
    for (let j = i + 1; j < byX.length; j++) {
      const leftPt = byX[i];
      const rightPt = byX[j];
      if (Math.abs(rightPt.rawPy - leftPt.rawPy) > 4) continue;
      if (Math.abs(rightPt.rawPx - leftPt.rawPx) <= 1.75) continue;
      const minDist = leftPt.radius + rightPt.radius + 5;
      const curDist = rightPt.pointX - leftPt.pointX;
      if (curDist < minDist) {
        const push = (minDist - curDist) / 2;
        const minXLeft = plotRect.left + leftPt.radius + 3;
        const maxXRight = plotRect.right - rightPt.radius - 3;
        leftPt.pointX = Math.max(minXLeft, Math.round((leftPt.pointX - push) * 10) / 10);
        rightPt.pointX = Math.min(
          maxXRight,
          Math.max(leftPt.pointX + minDist, Math.round((rightPt.pointX + push) * 10) / 10),
        );
        leftPt.jitterOffsetX = Math.round((leftPt.pointX - leftPt.rawPx) * 10) / 10;
        rightPt.jitterOffsetX = Math.round((rightPt.pointX - rightPt.rawPx) * 10) / 10;
      }
    }
  }

  return prepared;
}

function buildCandidatesForPoint(
  pt: InternalPoint,
  plotRect: PlotRect,
  safeMargin: number,
  leaderThresholdPx: number,
): CandidatePlacement[] {
  const minLeft = plotRect.left + safeMargin;
  const maxLeft = Math.max(minLeft, plotRect.right - safeMargin - pt.boxW);
  const minTop = plotRect.top + safeMargin;
  const maxTop = Math.max(minTop, plotRect.bottom - safeMargin - pt.boxH);

  const candidates: CandidatePlacement[] = [];
  const seenKeys = new Set<string>();

  for (let rIdx = 0; rIdx < CANDIDATE_RADII_PX.length; rIdx++) {
    const gap = CANDIDATE_RADII_PX[rIdx];
    for (let aIdx = 0; aIdx < CANDIDATE_ANGLES_DEG.length; aIdx++) {
      const deg = CANDIDATE_ANGLES_DEG[aIdx];
      const rad = (deg * Math.PI) / 180;
      const ux = Math.cos(rad);
      const uy = Math.sin(rad);

      // Place box center outward along (ux, uy) so nearest edge sits ~gap away from dot rim
      const halfExtent = Math.abs(ux) * (pt.boxW / 2) + Math.abs(uy) * (pt.boxH / 2);
      const centerDist = pt.radius + gap + halfExtent * 0.72;
      const rawLeft = pt.pointX + ux * centerDist - pt.boxW / 2;
      const rawTop = pt.pointY + uy * centerDist - pt.boxH / 2;

      const left = Math.round(Math.max(minLeft, Math.min(maxLeft, rawLeft)) * 2) / 2;
      const top = Math.round(Math.max(minTop, Math.min(maxTop, rawTop)) * 2) / 2;
      const key = `${left}:${top}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const box = makeRect(left, top, pt.boxW, pt.boxH);
      if (circleIntersectsRect(pt.pointX, pt.pointY, pt.radius + 1.5, box, 0)) {
        continue;
      }

      const anchorX = Math.max(box.left, Math.min(pt.pointX, box.right));
      const anchorY = Math.max(box.top, Math.min(pt.pointY, box.bottom));
      const edgeDist = Math.hypot(anchorX - pt.pointX, anchorY - pt.pointY);
      const needsLeaderLine = edgeDist > leaderThresholdPx;

      let leaderFromX = pt.pointX;
      let leaderFromY = pt.pointY;
      let leaderToX = anchorX;
      let leaderToY = anchorY;
      if (edgeDist > 1e-3) {
        const dx = (anchorX - pt.pointX) / edgeDist;
        const dy = (anchorY - pt.pointY) / edgeDist;
        leaderFromX = pt.pointX + dx * (pt.radius + 2.5);
        leaderFromY = pt.pointY + dy * (pt.radius + 2.5);
        leaderToX = anchorX - dx * 1.5;
        leaderToY = anchorY - dy * 1.5;
      }

      const clampShift = Math.hypot(left - rawLeft, top - rawTop);
      const baseCost = edgeDist * 0.9 + clampShift * 0.55 + (needsLeaderLine ? 6 : 0) + aIdx * 0.15;

      candidates.push({
        box,
        anchorX,
        anchorY,
        needsLeaderLine,
        leaderFromX,
        leaderFromY,
        leaderToX,
        leaderToY,
        baseCost,
      });
    }
  }

  // Fallback candidate if plotRect is extraordinarily cramped
  if (candidates.length === 0) {
    const left = Math.max(minLeft, Math.min(maxLeft, pt.pointX - pt.boxW / 2));
    const top = Math.max(minTop, Math.min(maxTop, pt.pointY - pt.radius - pt.boxH - 4));
    const box = makeRect(left, top, pt.boxW, pt.boxH);
    candidates.push({
      box,
      anchorX: left + pt.boxW / 2,
      anchorY: box.bottom,
      needsLeaderLine: false,
      leaderFromX: pt.pointX,
      leaderFromY: pt.pointY,
      leaderToX: left + pt.boxW / 2,
      leaderToY: box.bottom,
      baseCost: 50,
    });
  }

  return candidates;
}

function evaluateCandidatePenalty(
  pt: InternalPoint,
  cand: CandidatePlacement,
  allPoints: InternalPoint[],
  placedByIndex: Map<number, CandidatePlacement>,
  cornerBadges: LabelRect[],
  xThresholdPx: number | null,
  yThresholdPx: number | null,
): number {
  let penalty = cand.baseCost;

  // 1. Strict corner quadrant badge collision avoidance (highest priority alongside label-label)
  for (const badge of cornerBadges) {
    if (rectsOverlap(cand.box, badge, 4)) {
      penalty += 32000 + rectOverlapArea(cand.box, badge, 4) * 50;
    }
    if (
      cand.needsLeaderLine &&
      segmentIntersectsRect(
        cand.leaderFromX,
        cand.leaderFromY,
        cand.leaderToX,
        cand.leaderToY,
        badge,
        3,
      )
    ) {
      penalty += 9000;
    }
  }

  // Keep labels in their native Y half whenever possible so bottom-quadrant dots don't shoot long leaders into top quadrants
  if (typeof yThresholdPx === 'number') {
    if (pt.pointY >= yThresholdPx + 4 && cand.box.bottom <= yThresholdPx - 2) {
      penalty += 1200;
    } else if (pt.pointY <= yThresholdPx - 4 && cand.box.top >= yThresholdPx + 2) {
      penalty += 1200;
    }
  }

  // 2. Threshold dashed line straddling penalty
  if (
    typeof xThresholdPx === 'number' &&
    cand.box.left - 2 < xThresholdPx &&
    cand.box.right + 2 > xThresholdPx
  ) {
    penalty += 95;
  }
  if (
    typeof yThresholdPx === 'number' &&
    cand.box.top - 2 < yThresholdPx &&
    cand.box.bottom + 2 > yThresholdPx
  ) {
    penalty += 95;
  }

  // 3. Label box vs ALL scatter point circles & leader line vs ALL other scatter point circles
  for (const otherPt of allPoints) {
    if (circleIntersectsRect(otherPt.pointX, otherPt.pointY, otherPt.radius + 3, cand.box, 0)) {
      penalty += 15000;
    }
    if (cand.needsLeaderLine && otherPt.index !== pt.index) {
      const dist = pointToSegmentDistance(
        otherPt.pointX,
        otherPt.pointY,
        cand.leaderFromX,
        cand.leaderFromY,
        cand.leaderToX,
        cand.leaderToY,
      );
      if (dist < otherPt.radius + 4) {
        penalty += 5000 + (otherPt.radius + 4 - dist) * 200;
      }
    }
  }

  // 4. Label box vs already-placed label boxes + bidirectional leader-line anti-crossing
  for (const [otherIdx, placed] of placedByIndex.entries()) {
    if (otherIdx === pt.index) continue;

    if (rectsOverlap(cand.box, placed.box, 3)) {
      penalty += 22000 + rectOverlapArea(cand.box, placed.box, 3) * 40;
    }

    // Forward check: does candidate's leader line pierce an already-placed label box?
    if (
      cand.needsLeaderLine &&
      segmentIntersectsRect(
        cand.leaderFromX,
        cand.leaderFromY,
        cand.leaderToX,
        cand.leaderToY,
        placed.box,
        2,
      )
    ) {
      penalty += 5000;
    }

    // Reverse check: does an already-placed label's leader line pierce THIS candidate's box?
    if (
      placed.needsLeaderLine &&
      segmentIntersectsRect(
        placed.leaderFromX,
        placed.leaderFromY,
        placed.leaderToX,
        placed.leaderToY,
        cand.box,
        2,
      )
    ) {
      penalty += 5000;
    }

    // Leader-to-leader anti-crossing
    if (
      cand.needsLeaderLine &&
      placed.needsLeaderLine &&
      segmentsIntersect(
        cand.leaderFromX,
        cand.leaderFromY,
        cand.leaderToX,
        cand.leaderToY,
        placed.leaderFromX,
        placed.leaderFromY,
        placed.leaderToX,
        placed.leaderToY,
      )
    ) {
      penalty += 5000;
    }
  }

  return penalty;
}

export function solveQuadrantLabels(
  points: QuadrantInputPoint[],
  plotRect: PlotRect,
  options: QuadrantSolveOptions = {},
): PlacedQuadrantLabel[] {
  if (!Array.isArray(points) || points.length === 0) return [];

  const labelHeight = Math.max(16, Number(options.labelHeight ?? 20));
  const labelPadX = Math.max(4, Number(options.labelPadX ?? 7));
  const maxChars = Math.max(4, Number(options.maxChars ?? 11));
  const measureWidth = options.measureTextWidth ?? estimateLabelTextWidth;
  const leaderThresholdPx = Math.max(10, Number(options.leaderThresholdPx ?? 16));
  const safeMarginPx = Math.max(2, Number(options.safeMarginPx ?? 5));
  const jitterStepPx = Math.max(3, Number(options.jitterStepPx ?? 6));
  const xThresholdPx = options.xThresholdPx ?? null;
  const yThresholdPx = options.yThresholdPx ?? null;
  const cornerBadges = options.cornerBadgeBoxes ?? buildDefaultCornerBadgeBoxes(plotRect);

  const internalPoints = applyDeterministicHorizontalJitter(
    points,
    plotRect,
    jitterStepPx,
    measureWidth,
    labelPadX,
    labelHeight,
    maxChars,
  );

  const candidatesByIndex = new Map<number, CandidatePlacement[]>();
  for (const pt of internalPoints) {
    candidatesByIndex.set(
      pt.index,
      buildCandidatesForPoint(pt, plotRect, safeMarginPx, leaderThresholdPx),
    );
  }

  // Order placement from most crowded / selected points first so constrained cores lock clean lanes
  const placementOrder = [...internalPoints].sort((a, b) => {
    const crowdOf = (target: InternalPoint) =>
      internalPoints.reduce((acc, other) => {
        if (other.index === target.index) return acc;
        const d = Math.hypot(other.pointX - target.pointX, other.pointY - target.pointY);
        return acc + (d < 70 ? 70 - d : 0);
      }, 0);
    const diff = crowdOf(b) - crowdOf(a);
    if (Math.abs(diff) > 1) return diff;
    if (a.selected !== b.selected) return a.selected ? -1 : 1;
    return a.index - b.index;
  });

  const placedByIndex = new Map<number, CandidatePlacement>();
  const penaltyByIndex = new Map<number, number>();

  for (const pt of placementOrder) {
    const cands = candidatesByIndex.get(pt.index)!;
    let bestCand = cands[0];
    let bestScore = Infinity;
    for (const cand of cands) {
      const score = evaluateCandidatePenalty(
        pt,
        cand,
        internalPoints,
        placedByIndex,
        cornerBadges,
        xThresholdPx,
        yThresholdPx,
      );
      if (score < bestScore) {
        bestScore = score;
        bestCand = cand;
      }
    }
    placedByIndex.set(pt.index, bestCand);
    penaltyByIndex.set(pt.index, bestScore);
  }

  // 3-round coordinate-descent local refinement to eliminate any residual crossing or crowding
  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (const pt of placementOrder) {
      const current = placedByIndex.get(pt.index)!;
      placedByIndex.delete(pt.index);
      const currentScore = evaluateCandidatePenalty(
        pt,
        current,
        internalPoints,
        placedByIndex,
        cornerBadges,
        xThresholdPx,
        yThresholdPx,
      );
      if (currentScore < 20) {
        placedByIndex.set(pt.index, current);
        penaltyByIndex.set(pt.index, currentScore);
        continue;
      }
      const cands = candidatesByIndex.get(pt.index)!;
      let bestCand = current;
      let bestScore = currentScore;
      for (const cand of cands) {
        const score = evaluateCandidatePenalty(
          pt,
          cand,
          internalPoints,
          placedByIndex,
          cornerBadges,
          xThresholdPx,
          yThresholdPx,
        );
        if (score + 0.5 < bestScore) {
          bestScore = score;
          bestCand = cand;
          improved = true;
        }
      }
      placedByIndex.set(pt.index, bestCand);
      penaltyByIndex.set(pt.index, bestScore);
    }
    if (!improved) break;
  }

  // Recompute final exact penalty for each point in original input order
  return internalPoints.map((pt) => {
    const chosen = placedByIndex.get(pt.index)!;
    const finalPenalty = evaluateCandidatePenalty(
      pt,
      chosen,
      internalPoints,
      placedByIndex,
      cornerBadges,
      xThresholdPx,
      yThresholdPx,
    );
    return {
      id: pt.id,
      label: pt.label,
      displayText: pt.displayText,
      pointX: pt.pointX,
      pointY: pt.pointY,
      rawPx: pt.rawPx,
      rawPy: pt.rawPy,
      jitterOffsetX: pt.jitterOffsetX,
      radius: pt.radius,
      selected: pt.selected,
      box: chosen.box,
      anchorX: chosen.anchorX,
      anchorY: chosen.anchorY,
      needsLeaderLine: chosen.needsLeaderLine,
      leaderFromX: chosen.leaderFromX,
      leaderFromY: chosen.leaderFromY,
      leaderToX: chosen.leaderToX,
      leaderToY: chosen.leaderToY,
      penalty: finalPenalty,
    };
  });
}
