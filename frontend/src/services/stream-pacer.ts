/**
 * 自适应时间驱动流式逐字渲染调度器（Browser rAF Pacer）：
 * - 在 60Hz/120Hz/144Hz/240Hz 显示器上按真实时间（ms）归一化打字速率，避免高刷屏瞬间闪完；
 * - 支持顺序化 GenUI 块编排（sequentialUiReveal）：先逐字打完上文 Markdown，再按节拍逐个浮现已水合 UI 卡片，最后继续下文；
 * - 支持 reconcile() 无闪烁对齐后端水合块，保留已打出的前缀而不瞬间跳满 100%；
 * - 在无 requestAnimationFrame 的 Node 单测环境下自动同步直通，零定时残留。
 */

export interface StreamPacerOptions {
  onUpdate: (displayed: string) => void;
  onComplete?: (finalText: string) => void;
  maxFinishFrames?: number;
  maxFinishMs?: number;
}

export interface StreamPacer {
  pushTarget: (fullText: string) => void;
  reset: (replacementText?: string) => void;
  finish: (finalText: string, onDone?: () => void) => void;
  cancel: () => void;
  getDisplayed: () => string;
  isActive: () => boolean;
}

export interface PacedGenUiBlock {
  id: string;
  kind: string;
  text?: string | null;
  status?: string;
  [key: string]: any;
}

export interface BlockStreamPacerOptions<T extends PacedGenUiBlock> {
  onUpdate: (displayedBlocks: T[]) => void;
  onComplete?: (finalBlocks: T[]) => void;
  maxFinishFrames?: number;
  maxFinishMs?: number;
  /** 开启后按顺序逐块展现：先打完前段 Markdown，再逐个错峰浮现已水合 UI 卡片。 */
  sequentialUiReveal?: boolean;
  /** 顺序模式下每个已水合 UI 块错峰浮现的时间间隔（ms）。 */
  uiRevealStaggerMs?: number;
}

export interface BlockStreamPacer<T extends PacedGenUiBlock> {
  pushBlocks: (blocks: T[]) => void;
  reconcile: (replacementBlocks: T[]) => void;
  seedDisplayed: (displayedBlocks: T[]) => void;
  reset: (replacementBlocks?: T[]) => void;
  finish: (finalBlocks: T[], onDone?: () => void) => void;
  flush: () => T[];
  cancel: () => void;
  getDisplayedBlocks: () => T[];
  isActive: () => boolean;
}

const DEFAULT_FRAME_MS = 16.67;
const MAX_CLAMPED_FRAME_MS = 64;

function hasRaf(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.cancelAnimationFrame === 'function'
  );
}

function resolveFrameDeltaMs(timestamp: unknown, lastTimestamp: number | null): number {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
    return DEFAULT_FRAME_MS;
  }
  if (lastTimestamp === null) {
    return DEFAULT_FRAME_MS;
  }
  const raw = timestamp - lastTimestamp;
  if (raw <= 0) return DEFAULT_FRAME_MS;
  return Math.min(MAX_CLAMPED_FRAME_MS, Math.max(1, raw));
}

function computeTargetCharsPerSec(
  backlog: number,
  finishing: boolean,
  remainingFinishMs: number,
): number {
  if (backlog <= 0) return 0;
  if (finishing) {
    const safeSec = Math.max(0.24, remainingFinishMs / 1000);
    // 兼顾肉眼清晰打字节奏（至少 ~48 字/秒）与长回复不拖沓
    return Math.min(260, Math.max(48, backlog / safeSec));
  }
  if (backlog <= 6) return 38;
  if (backlog <= 18) return 48;
  if (backlog <= 48) return 62;
  if (backlog <= 120) return 82;
  return Math.min(160, Math.max(95, backlog / 1.15));
}

/**
 * 计算单帧应释放的字符数（主要用于兼容无 timestamp 的帧调度与既有单测契约）。
 */
export function computeStepChars(
  backlog: number,
  finishing: boolean,
  maxFinishFrames = 36,
): number {
  if (backlog <= 0) return 0;
  if (finishing) {
    return Math.max(1, Math.ceil(backlog / Math.max(8, maxFinishFrames)));
  }
  if (backlog <= 4) return 1;
  if (backlog <= 14) return 2;
  if (backlog <= 36) return 3;
  if (backlog <= 90) return 5;
  return Math.max(6, Math.ceil(backlog / 18));
}

export function createStreamPacer(options: StreamPacerOptions): StreamPacer {
  const maxFinishFrames = options.maxFinishFrames ?? 32;
  const maxFinishMs = options.maxFinishMs ?? 1750;
  let target = '';
  let displayed = '';
  let finishing = false;
  let finishCallback: (() => void) | null = null;
  let rafId: number | null = null;
  let remainingFinishFrames = maxFinishFrames;
  let remainingFinishMs = maxFinishMs;
  let lastFrameTs: number | null = null;
  let charBudget = 0;

  function stopFrame() {
    if (rafId !== null && hasRaf()) {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastFrameTs = null;
    charBudget = 0;
  }

  function completeIfReady() {
    if (!finishing || displayed.length < target.length) return;
    finishing = false;
    stopFrame();
    const cb = finishCallback;
    finishCallback = null;
    options.onComplete?.(displayed);
    cb?.();
  }

  function tick(timestamp?: number) {
    rafId = null;
    const backlog = target.length - displayed.length;
    if (backlog <= 0) {
      completeIfReady();
      return;
    }

    let step = 0;
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      const dtMs = resolveFrameDeltaMs(timestamp, lastFrameTs);
      lastFrameTs = timestamp;
      const cps = computeTargetCharsPerSec(backlog, finishing, remainingFinishMs);
      charBudget += (cps * dtMs) / 1000;
      if (charBudget >= 1) {
        step = Math.min(backlog, Math.floor(charBudget));
        charBudget -= step;
      }
      if (finishing) {
        remainingFinishMs = Math.max(220, remainingFinishMs - dtMs);
      }
    } else {
      step = computeStepChars(backlog, finishing, remainingFinishFrames);
      if (finishing && remainingFinishFrames > 4) {
        remainingFinishFrames -= 1;
      }
    }

    if (step > 0) {
      const nextLen = Math.min(target.length, displayed.length + step);
      displayed = target.slice(0, nextLen);
      options.onUpdate(displayed);
    }
    if (displayed.length < target.length) {
      schedule();
    } else {
      completeIfReady();
    }
  }

  function schedule() {
    if (rafId !== null || !hasRaf()) return;
    rafId = window.requestAnimationFrame(tick);
  }

  return {
    pushTarget(fullText: string) {
      const next = String(fullText ?? '');
      finishing = false;
      finishCallback = null;
      if (!next.startsWith(displayed)) {
        // 发生内容改写时从公共前缀继续平滑渲染
        let prefix = 0;
        const limit = Math.min(displayed.length, next.length);
        while (prefix < limit && displayed[prefix] === next[prefix]) prefix += 1;
        displayed = next.slice(0, prefix);
      }
      target = next;
      if (!hasRaf()) {
        displayed = target;
        options.onUpdate(displayed);
        return;
      }
      schedule();
    },

    reset(replacementText = '') {
      stopFrame();
      finishing = false;
      finishCallback = null;
      target = String(replacementText ?? '');
      displayed = target;
      options.onUpdate(displayed);
    },

    finish(finalText: string, onDone?: () => void) {
      const next = String(finalText ?? '');
      if (!hasRaf()) {
        stopFrame();
        finishing = false;
        finishCallback = null;
        target = next;
        displayed = next;
        options.onUpdate(displayed);
        options.onComplete?.(displayed);
        onDone?.();
        return;
      }
      if (!next.startsWith(displayed)) {
        let prefix = 0;
        const limit = Math.min(displayed.length, next.length);
        while (prefix < limit && displayed[prefix] === next[prefix]) prefix += 1;
        displayed = next.slice(0, prefix);
      }
      target = next;
      if (displayed.length >= target.length) {
        stopFrame();
        finishing = false;
        finishCallback = null;
        options.onUpdate(displayed);
        options.onComplete?.(displayed);
        onDone?.();
        return;
      }
      finishing = true;
      remainingFinishFrames = maxFinishFrames;
      const backlog = target.length - displayed.length;
      remainingFinishMs = Math.min(maxFinishMs, Math.max(520, (backlog / 54) * 1000));
      finishCallback = onDone ?? null;
      schedule();
    },

    cancel() {
      stopFrame();
      finishing = false;
      finishCallback = null;
      target = '';
      displayed = '';
    },

    getDisplayed() {
      return displayed;
    },

    isActive() {
      return rafId !== null || finishing;
    },
  };
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

/**
 * GenUI 块流时间驱动逐字与顺序浮现调度器（Browser rAF Block Pacer）：
 * - 对流式 `kind === 'markdown'` 块按真实时间平滑推进可见字数，消除高刷屏瞬间闪完；
 * - 开启 `sequentialUiReveal` 时，按从上到下的阅读顺序：先打完上文，再按节拍逐个浮现已水合 UI 块；
 * - `reconcile()` 在后端水合/对齐块结构时保留已打出的前缀继续平滑收口，不再瞬间跳满 100%；
 * - 在无 rAF 的 Node 单测环境下支持同步直通与无缝交接。
 */
export function createBlockStreamPacer<T extends PacedGenUiBlock>(
  options: BlockStreamPacerOptions<T>,
): BlockStreamPacer<T> {
  const maxFinishFrames = options.maxFinishFrames ?? 24;
  const maxFinishMs = options.maxFinishMs ?? 1850;
  const sequentialUiReveal = Boolean(options.sequentialUiReveal);
  const uiRevealStaggerMs = options.uiRevealStaggerMs ?? 140;

  let targetBlocks: T[] = [];
  const revealedById = new Map<string, number>();
  const lastTextById = new Map<string, string>();
  const revealedUiIds = new Set<string>();
  let finishing = false;
  let finishCallback: (() => void) | null = null;
  let rafId: number | null = null;
  let remainingFinishFrames = maxFinishFrames;
  let remainingFinishMs = maxFinishMs;
  let lastFrameTs: number | null = null;
  let charBudget = 0;
  let uiCooldownMs = 0;

  function stopFrame() {
    if (rafId !== null && hasRaf()) {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastFrameTs = null;
    charBudget = 0;
    uiCooldownMs = 0;
  }

  function isHydratedUiBlock(block: T | null | undefined): boolean {
    return Boolean(
      block && block.kind === 'ui' && block.status !== 'skeleton' && block.status !== 'dropped',
    );
  }

  function isLiveStreamingGenerativeUi(block: T | null | undefined): boolean {
    return Boolean(block && block.kind === 'ui' && block.component === 'intelligent_ui');
  }

  function totalPendingMarkdownChars(): number {
    let total = 0;
    for (const block of targetBlocks) {
      if (!block || block.kind !== 'markdown') continue;
      const fullLen = String(block.text ?? '').length;
      const revealed = revealedById.get(block.id) ?? 0;
      if (revealed < fullLen) total += fullLen - revealed;
    }
    return total;
  }

  function hasPendingMarkdown(): boolean {
    return totalPendingMarkdownChars() > 0;
  }

  function hasPendingSequentialUi(): boolean {
    if (!sequentialUiReveal) return false;
    for (const block of targetBlocks) {
      if (isHydratedUiBlock(block) && !revealedUiIds.has(block.id)) {
        return true;
      }
    }
    return false;
  }

  function hasPendingWork(): boolean {
    return hasPendingMarkdown() || hasPendingSequentialUi();
  }

  function buildSnapshot(): T[] {
    if (!sequentialUiReveal) {
      return targetBlocks.map((block) => {
        if (!block || block.kind !== 'markdown') return { ...block };
        const fullText = String(block.text ?? '');
        const revealed = Math.min(fullText.length, revealedById.get(block.id) ?? 0);
        const stillTyping = revealed < fullText.length;
        return {
          ...block,
          text: fullText.slice(0, revealed),
          status: stillTyping ? 'streaming' : block.status,
        };
      });
    }

    const out: T[] = [];
    let blockedByEarlier = false;
    for (const block of targetBlocks) {
      if (!block) continue;
      if (block.kind === 'markdown') {
        if (blockedByEarlier) continue;
        const fullText = String(block.text ?? '');
        const revealed = Math.min(fullText.length, revealedById.get(block.id) ?? 0);
        const stillTyping = revealed < fullText.length;
        out.push({
          ...block,
          text: fullText.slice(0, revealed),
          status: stillTyping ? 'streaming' : block.status,
        });
        if (stillTyping) {
          blockedByEarlier = true;
        }
        continue;
      }
      if (block.kind === 'ui') {
        if (block.status === 'dropped') continue;
        if (isLiveStreamingGenerativeUi(block)) {
          // 生成式 UI 画布自身具备逐行 AST 增量流式编译能力，收到首帧立即挂载上屏，绝不等上方打字机跑完
          revealedUiIds.add(block.id);
          out.push({ ...block });
          if (Boolean(block.props?.streaming || block.props?.skeleton)) {
            blockedByEarlier = true;
          }
          continue;
        }
        if (block.status === 'skeleton') {
          // 实时流式骨架立即透出，提示卡片正在构建
          out.push({ ...block });
          continue;
        }
        if (revealedUiIds.has(block.id)) {
          out.push({ ...block });
          continue;
        }
        // 尚未轮到该已水合 UI 块浮现：暂挂并阻断后续块提前抢镜
        blockedByEarlier = true;
        continue;
      }
      if (!blockedByEarlier) {
        out.push({ ...block });
      }
    }
    return out;
  }

  function pruneStaleIds(nextBlocks: T[]) {
    const validIds = new Set(nextBlocks.map((b) => b.id));
    for (const id of [...revealedById.keys()]) {
      if (!validIds.has(id)) {
        revealedById.delete(id);
        lastTextById.delete(id);
      }
    }
    for (const id of [...revealedUiIds]) {
      if (!validIds.has(id)) {
        revealedUiIds.delete(id);
      }
    }
  }

  function syncTargetBlocks(rawBlocks: T[], snapAll: boolean) {
    const nextBlocks = Array.isArray(rawBlocks)
      ? rawBlocks.filter(Boolean).map((b) => ({ ...b }))
      : [];
    const prevMdOrder: Array<{ id: string; displayed: string }> = [];
    const prevRevealedUiComponents = new Set<string>();
    for (const prev of targetBlocks) {
      if (prev && prev.kind === 'markdown') {
        const prevFull = lastTextById.get(prev.id) ?? String(prev.text ?? '');
        const prevRev = revealedById.get(prev.id) ?? prevFull.length;
        prevMdOrder.push({ id: prev.id, displayed: prevFull.slice(0, prevRev) });
      } else if (prev && isHydratedUiBlock(prev) && revealedUiIds.has(prev.id)) {
        if (prev.component) prevRevealedUiComponents.add(String(prev.component));
      }
    }

    let mdCursor = 0;
    for (const block of nextBlocks) {
      if (block.kind === 'markdown') {
        const fullText = String(block.text ?? '');
        if (snapAll) {
          revealedById.set(block.id, fullText.length);
          lastTextById.set(block.id, fullText);
          mdCursor += 1;
          continue;
        }
        let prevDisplayed = '';
        if (revealedById.has(block.id)) {
          const prevFull = lastTextById.get(block.id) ?? '';
          const prevRev = revealedById.get(block.id) ?? 0;
          prevDisplayed = prevFull.slice(0, prevRev);
        } else if (mdCursor < prevMdOrder.length) {
          // 服务端在 completed/reconcile 时若重命名了 markdown 块 ID，按位置公共前缀无缝衔接避免闪白
          const candidate = prevMdOrder[mdCursor].displayed;
          if (candidate && fullText.startsWith(candidate)) {
            prevDisplayed = candidate;
          }
        }
        const nextRev = fullText.startsWith(prevDisplayed)
          ? prevDisplayed.length
          : commonPrefixLength(prevDisplayed, fullText);
        revealedById.set(block.id, nextRev);
        lastTextById.set(block.id, fullText);
        mdCursor += 1;
      } else if (isHydratedUiBlock(block)) {
        if (snapAll) {
          revealedUiIds.add(block.id);
        } else if (
          !revealedUiIds.has(block.id) &&
          block.component &&
          prevRevealedUiComponents.has(String(block.component))
        ) {
          // 已经浮现过的同类卡片在 ID 重命名时保持常显，不重复闪烁
          revealedUiIds.add(block.id);
        }
      }
    }

    targetBlocks = nextBlocks;
    pruneStaleIds(nextBlocks);
  }

  function completeIfReady() {
    if (!finishing || hasPendingWork()) return;
    finishing = false;
    stopFrame();
    const cb = finishCallback;
    finishCallback = null;
    const finalSnapshot = buildSnapshot();
    options.onComplete?.(finalSnapshot);
    cb?.();
  }

  function tick(timestamp?: number) {
    rafId = null;
    const hasRealTs = typeof timestamp === 'number' && Number.isFinite(timestamp);
    const dtMs = hasRealTs ? resolveFrameDeltaMs(timestamp, lastFrameTs) : DEFAULT_FRAME_MS;
    if (hasRealTs) {
      lastFrameTs = timestamp;
    }

    let advanced = false;

    if (sequentialUiReveal) {
      // 顺序编排：找到第一个尚未完成的块并推进它
      const totalBacklog = totalPendingMarkdownChars();
      for (const block of targetBlocks) {
        if (!block) continue;
        if (block.kind === 'markdown') {
          const fullText = String(block.text ?? '');
          const revealed = revealedById.get(block.id) ?? 0;
          const backlog = fullText.length - revealed;
          if (backlog <= 0) continue;

          let step = 0;
          if (hasRealTs) {
            const blockFinishing = finishing || block.status !== 'streaming';
            const cps = computeTargetCharsPerSec(
              Math.max(backlog, totalBacklog),
              blockFinishing,
              remainingFinishMs,
            );
            charBudget += (cps * dtMs) / 1000;
            if (charBudget >= 1) {
              step = Math.min(backlog, Math.floor(charBudget));
              charBudget -= step;
            }
          } else {
            const blockFinishing = finishing || block.status !== 'streaming';
            step = computeStepChars(backlog, blockFinishing, remainingFinishFrames);
          }

          if (step > 0) {
            revealedById.set(block.id, Math.min(fullText.length, revealed + step));
            advanced = true;
            // 刚打完当前 markdown 时留出极短停顿，再让下一张卡片自然浮现
            if (revealed + step >= fullText.length) {
              uiCooldownMs = Math.min(uiRevealStaggerMs, 95);
            }
          }
          break;
        }
        if (isHydratedUiBlock(block) && !revealedUiIds.has(block.id)) {
          if (hasRealTs) {
            uiCooldownMs -= dtMs;
            if (uiCooldownMs <= 0) {
              revealedUiIds.add(block.id);
              uiCooldownMs = uiRevealStaggerMs;
              advanced = true;
            }
          } else {
            // 无 timestamp 的确定性单测环境：每帧浮现 1 个 UI 块
            revealedUiIds.add(block.id);
            advanced = true;
          }
          break;
        }
      }
    } else {
      for (const block of targetBlocks) {
        if (!block || block.kind !== 'markdown') continue;
        const fullText = String(block.text ?? '');
        const revealed = revealedById.get(block.id) ?? 0;
        const backlog = fullText.length - revealed;
        if (backlog <= 0) continue;
        const blockFinishing = finishing || block.status !== 'streaming';
        let step = 0;
        if (hasRealTs) {
          const cps = computeTargetCharsPerSec(backlog, blockFinishing, remainingFinishMs);
          charBudget += (cps * dtMs) / 1000;
          if (charBudget >= 1) {
            step = Math.min(backlog, Math.floor(charBudget));
            charBudget -= step;
          }
        } else {
          step = computeStepChars(backlog, blockFinishing, remainingFinishFrames);
        }
        if (step > 0) {
          revealedById.set(block.id, Math.min(fullText.length, revealed + step));
          advanced = true;
        }
      }
    }

    if (finishing) {
      if (hasRealTs) {
        remainingFinishMs = Math.max(220, remainingFinishMs - dtMs);
      } else if (remainingFinishFrames > 4) {
        remainingFinishFrames -= 1;
      }
    }

    if (advanced) {
      options.onUpdate(buildSnapshot());
    }
    if (hasPendingWork()) {
      schedule();
    } else {
      completeIfReady();
    }
  }

  function schedule() {
    if (rafId !== null || !hasRaf()) return;
    rafId = window.requestAnimationFrame(tick);
  }

  return {
    pushBlocks(blocks: T[]) {
      finishing = false;
      finishCallback = null;
      const snapAll = !hasRaf();
      syncTargetBlocks(blocks, snapAll);
      options.onUpdate(buildSnapshot());
      if (!snapAll && hasPendingWork()) {
        schedule();
      } else {
        stopFrame();
      }
    },

    reconcile(replacementBlocks: T[] = []) {
      finishing = false;
      finishCallback = null;
      const snapAll = !hasRaf();
      syncTargetBlocks(replacementBlocks, snapAll);
      options.onUpdate(buildSnapshot());
      if (!snapAll && hasPendingWork()) {
        schedule();
      } else {
        stopFrame();
      }
    },

    seedDisplayed(displayedBlocks: T[]) {
      stopFrame();
      finishing = false;
      finishCallback = null;
      revealedById.clear();
      lastTextById.clear();
      revealedUiIds.clear();
      syncTargetBlocks(displayedBlocks, true);
    },

    reset(replacementBlocks: T[] = []) {
      stopFrame();
      finishing = false;
      finishCallback = null;
      revealedById.clear();
      lastTextById.clear();
      revealedUiIds.clear();
      syncTargetBlocks(replacementBlocks, true);
      options.onUpdate(buildSnapshot());
    },

    finish(finalBlocks: T[], onDone?: () => void) {
      if (!hasRaf()) {
        stopFrame();
        finishing = false;
        finishCallback = null;
        syncTargetBlocks(finalBlocks, true);
        const snap = buildSnapshot();
        options.onUpdate(snap);
        options.onComplete?.(snap);
        onDone?.();
        return;
      }
      syncTargetBlocks(finalBlocks, false);
      const snap = buildSnapshot();
      options.onUpdate(snap);
      if (!hasPendingWork()) {
        stopFrame();
        finishing = false;
        finishCallback = null;
        options.onComplete?.(snap);
        onDone?.();
        return;
      }
      finishing = true;
      remainingFinishFrames = maxFinishFrames;
      const backlog = totalPendingMarkdownChars();
      remainingFinishMs = Math.min(maxFinishMs, Math.max(580, (backlog / 52) * 1000));
      finishCallback = onDone ?? null;
      schedule();
    },

    flush() {
      stopFrame();
      finishing = false;
      finishCallback = null;
      for (const block of targetBlocks) {
        if (!block) continue;
        if (block.kind === 'markdown') {
          const fullText = String(block.text ?? '');
          revealedById.set(block.id, fullText.length);
          lastTextById.set(block.id, fullText);
        } else if (isHydratedUiBlock(block)) {
          revealedUiIds.add(block.id);
        }
      }
      const snap = buildSnapshot();
      options.onUpdate(snap);
      return snap;
    },

    cancel() {
      stopFrame();
      finishing = false;
      finishCallback = null;
      targetBlocks = [];
      revealedById.clear();
      lastTextById.clear();
      revealedUiIds.clear();
    },

    getDisplayedBlocks() {
      return buildSnapshot();
    },

    isActive() {
      return rafId !== null || finishing;
    },
  };
}
