/**
 * 自适应 60fps 流式逐字渲染调度器（Browser rAF Pacer）：
 * - 将真实 SSE delta（含安全缓冲区释放的尾段分片）平滑铺开为肉眼清晰可见的逐字流式输出；
 * - 根据待渲染队列长度自适应调节每帧输出字数，既保证流畅打字机节奏，又将尾段收口严格控制在 ~550ms 内；
 * - 在无 requestAnimationFrame 的 Node 单测环境下自动同步直通，零定时残留。
 */

export interface StreamPacerOptions {
  onUpdate: (displayed: string) => void;
  onComplete?: (finalText: string) => void;
  maxFinishFrames?: number;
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
}

export interface BlockStreamPacer<T extends PacedGenUiBlock> {
  pushBlocks: (blocks: T[]) => void;
  seedDisplayed: (displayedBlocks: T[]) => void;
  reset: (replacementBlocks?: T[]) => void;
  finish: (finalBlocks: T[], onDone?: () => void) => void;
  flush: () => T[];
  cancel: () => void;
  getDisplayedBlocks: () => T[];
  isActive: () => boolean;
}

function hasRaf(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.cancelAnimationFrame === 'function'
  );
}

/**
 * 计算单帧应释放的字符数：短缓冲平稳吐字（2~3字/帧），长尾段平滑加速确保 ~0.55s 内收口。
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
  let target = '';
  let displayed = '';
  let finishing = false;
  let finishCallback: (() => void) | null = null;
  let rafId: number | null = null;
  let remainingFinishFrames = maxFinishFrames;

  function stopFrame() {
    if (rafId !== null && hasRaf()) {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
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

  function tick() {
    rafId = null;
    const backlog = target.length - displayed.length;
    if (backlog <= 0) {
      completeIfReady();
      return;
    }
    const step = computeStepChars(backlog, finishing, remainingFinishFrames);
    if (finishing && remainingFinishFrames > 4) {
      remainingFinishFrames -= 1;
    }
    const nextLen = Math.min(target.length, displayed.length + step);
    displayed = target.slice(0, nextLen);
    options.onUpdate(displayed);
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
 * GenUI 块流 60fps 逐字渲染调度器（Browser rAF Block Pacer）：
 * - 对流式 `kind === 'markdown'` 块按帧平滑推进可见字数，避免网络分片突兀整段弹入；
 * - UI 骨架与水合块零延迟直通渲染，确保卡片与骨架即时落地；
 * - 在 `completed` / `reset` / `cancelled` 或无 rAF 的 Node 单测环境下支持同步直通与无缝交接。
 */
export function createBlockStreamPacer<T extends PacedGenUiBlock>(
  options: BlockStreamPacerOptions<T>,
): BlockStreamPacer<T> {
  const maxFinishFrames = options.maxFinishFrames ?? 24;
  let targetBlocks: T[] = [];
  const revealedById = new Map<string, number>();
  const lastTextById = new Map<string, string>();
  let finishing = false;
  let finishCallback: (() => void) | null = null;
  let rafId: number | null = null;
  let remainingFinishFrames = maxFinishFrames;

  function stopFrame() {
    if (rafId !== null && hasRaf()) {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
  }

  function hasPendingMarkdown(): boolean {
    for (const block of targetBlocks) {
      if (!block || block.kind !== 'markdown') continue;
      const fullLen = String(block.text ?? '').length;
      const revealed = revealedById.get(block.id) ?? 0;
      if (revealed < fullLen) return true;
    }
    return false;
  }

  function buildSnapshot(): T[] {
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

  function pruneStaleIds(nextBlocks: T[]) {
    const validIds = new Set(nextBlocks.map((b) => b.id));
    for (const id of [...revealedById.keys()]) {
      if (!validIds.has(id)) {
        revealedById.delete(id);
        lastTextById.delete(id);
      }
    }
  }

  function syncTargetBlocks(rawBlocks: T[], snapAll: boolean) {
    const nextBlocks = Array.isArray(rawBlocks)
      ? rawBlocks.filter(Boolean).map((b) => ({ ...b }))
      : [];
    const prevMdOrder: Array<{ id: string; displayed: string }> = [];
    for (const prev of targetBlocks) {
      if (prev && prev.kind === 'markdown') {
        const prevFull = lastTextById.get(prev.id) ?? String(prev.text ?? '');
        const prevRev = revealedById.get(prev.id) ?? prevFull.length;
        prevMdOrder.push({ id: prev.id, displayed: prevFull.slice(0, prevRev) });
      }
    }

    let mdCursor = 0;
    for (const block of nextBlocks) {
      if (block.kind !== 'markdown') continue;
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
        // 服务端在 completed 时若重命名了 markdown 块 ID，按位置公共前缀无缝衔接避免闪白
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
    }

    targetBlocks = nextBlocks;
    pruneStaleIds(nextBlocks);
  }

  function completeIfReady() {
    if (!finishing || hasPendingMarkdown()) return;
    finishing = false;
    stopFrame();
    const cb = finishCallback;
    finishCallback = null;
    const finalSnapshot = buildSnapshot();
    options.onComplete?.(finalSnapshot);
    cb?.();
  }

  function tick() {
    rafId = null;
    let advanced = false;
    for (const block of targetBlocks) {
      if (!block || block.kind !== 'markdown') continue;
      const fullText = String(block.text ?? '');
      const revealed = revealedById.get(block.id) ?? 0;
      const backlog = fullText.length - revealed;
      if (backlog <= 0) continue;
      const blockFinishing = finishing || block.status !== 'streaming';
      const step = computeStepChars(backlog, blockFinishing, remainingFinishFrames);
      revealedById.set(block.id, Math.min(fullText.length, revealed + step));
      advanced = true;
    }
    if (finishing && remainingFinishFrames > 4) {
      remainingFinishFrames -= 1;
    }
    if (advanced) {
      options.onUpdate(buildSnapshot());
    }
    if (hasPendingMarkdown()) {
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
      if (!snapAll && hasPendingMarkdown()) {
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
      syncTargetBlocks(displayedBlocks, true);
    },

    reset(replacementBlocks: T[] = []) {
      stopFrame();
      finishing = false;
      finishCallback = null;
      revealedById.clear();
      lastTextById.clear();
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
      if (!hasPendingMarkdown()) {
        stopFrame();
        finishing = false;
        finishCallback = null;
        options.onComplete?.(snap);
        onDone?.();
        return;
      }
      finishing = true;
      remainingFinishFrames = maxFinishFrames;
      finishCallback = onDone ?? null;
      schedule();
    },

    flush() {
      stopFrame();
      finishing = false;
      finishCallback = null;
      for (const block of targetBlocks) {
        if (block && block.kind === 'markdown') {
          const fullText = String(block.text ?? '');
          revealedById.set(block.id, fullText.length);
          lastTextById.set(block.id, fullText);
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
    },

    getDisplayedBlocks() {
      return buildSnapshot();
    },

    isActive() {
      return rafId !== null || finishing;
    },
  };
}
