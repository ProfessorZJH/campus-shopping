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
