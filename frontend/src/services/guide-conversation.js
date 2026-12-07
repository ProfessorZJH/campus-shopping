import { api, query, stream } from './api.js';

const conversationPath = (id, suffix) => '/ai/conversations/' + encodeURIComponent(id) + suffix;

export function abortableWait(milliseconds, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve(true);
    }, milliseconds);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export const GUIDE_STAGE_LABELS = Object.freeze({
  recall: '正在检索商品与知识…',
  generating: '正在生成导购建议…',
  verifying: '正在实时核验价格与库存…',
});

export function guideStageLabel(stage) {
  const normalized = String(stage || '')
    .trim()
    .toLowerCase();
  if (normalized === 'recall' || normalized === 'retrieving' || normalized === 'retrieval') {
    return GUIDE_STAGE_LABELS.recall;
  }
  if (normalized === 'generating' || normalized === 'generation' || normalized === 'answering') {
    return GUIDE_STAGE_LABELS.generating;
  }
  if (
    normalized === 'verifying' ||
    normalized === 'verification' ||
    normalized === 'revalidating'
  ) {
    return GUIDE_STAGE_LABELS.verifying;
  }
  return '正在为你挑选商品…';
}

export function normalizeProposalPreview(payload) {
  const safePayload = payload && typeof payload === 'object' ? payload : {};
  const raw =
    safePayload.data && typeof safePayload.data === 'object' ? safePayload.data : safePayload;
  const rawItems = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.proposal?.items)
      ? raw.proposal.items
      : [];
  const rawCitations = Array.isArray(raw.citations) ? raw.citations : [];
  const rawConvId = safePayload.conversationId || raw.conversationId;
  const rawPropId = raw.proposalId || raw.proposal?.id;
  return {
    conversationId: typeof rawConvId === 'string' && rawConvId ? rawConvId : null,
    proposalId: typeof rawPropId === 'string' && rawPropId ? rawPropId : null,
    items: rawItems
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .map((item) => ({ ...item })),
    citations: rawCitations
      .filter((citation) => citation && typeof citation === 'object' && !Array.isArray(citation))
      .map((citation) => ({
        documentId: String(citation.documentId || ''),
        title: String(citation.title || ''),
        snippet: String(citation.snippet || ''),
      })),
    expiresAt: raw.expiresAt || raw.proposal?.expiresAt || null,
    verificationStage:
      typeof raw.verificationStage === 'string' && raw.verificationStage.trim()
        ? raw.verificationStage.trim()
        : 'SNAPSHOT',
    commitReady: raw.commitReady === true,
  };
}

export function reconcileStreamedAnswer(streamedText, completedPayload) {
  const draft = String(streamedText ?? '');
  const base = completedPayload && typeof completedPayload === 'object' ? completedPayload : {};
  const explicit = typeof base.answer === 'string' ? base.answer : '';
  const hasExplicit = explicit.trim().length > 0;
  const answer = hasExplicit ? explicit : draft || '暂时没有找到合适答案';
  const overridden = Boolean(hasExplicit && draft.trim() && draft.trim() !== explicit.trim());
  return {
    answerPayload: { ...base, answer },
    answer,
    overridden,
  };
}

function hasExpectedAnswer(messageHistory, expectedQuestion, knownLastMessage, knownCount = null) {
  if (!Array.isArray(messageHistory)) return false;
  if (!expectedQuestion) return true;
  const lastQuestion = messageHistory.length - 2;
  const tailQuestion = messageHistory[lastQuestion];
  const tailAnswer = messageHistory[messageHistory.length - 1];
  if (
    lastQuestion < 0 ||
    tailQuestion?.role !== 'user' ||
    tailQuestion.content !== expectedQuestion ||
    tailAnswer?.role !== 'assistant'
  ) {
    return false;
  }
  if (typeof knownCount === 'number' && knownCount >= 0) {
    return messageHistory.length >= knownCount + 2;
  }
  if (knownLastMessage?.id && tailAnswer?.id) {
    return tailAnswer.id !== knownLastMessage.id;
  }
  let knownLastIndex = -1;
  if (knownLastMessage) {
    for (let index = messageHistory.length - 1; index >= 0; index -= 1) {
      const message = messageHistory[index];
      if (
        message &&
        message.role === knownLastMessage.role &&
        message.content === knownLastMessage.content
      ) {
        knownLastIndex = index;
        break;
      }
    }
  }
  return knownLastIndex < 0 || knownLastIndex < lastQuestion;
}

function failedEventError(payload) {
  const code = payload?.errorCode || payload?.data?.errorCode || 'AI0001';
  return Object.assign(new Error('智能服务暂不可用，请稍后重试'), { code });
}

function disconnectedError() {
  return Object.assign(new Error('流式连接中断，请稍后重试'), { code: 'NETWORK' });
}

/**
 * 导购页面的 HTTP/SSE 传输边界。
 *
 * 页面仍负责 Vue 状态和身份代次；本模块只负责会话 API、流式事件归一化和断线恢复。
 * 依赖可注入，便于在不启动浏览器或后端的情况下验证协议行为。
 */
export function createGuideConversationTransport({
  request = api,
  streamRequest = stream,
  sleep = abortableWait,
} = {}) {
  async function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return false;
    if (sleep === abortableWait) return abortableWait(ms, signal);
    if (!signal) {
      await sleep(ms);
      return true;
    }
    return new Promise((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        resolve(false);
      };
      signal.addEventListener?.('abort', onAbort, { once: true });
      Promise.resolve(sleep(ms, signal)).then(
        () => {
          if (done) return;
          done = true;
          signal.removeEventListener?.('abort', onAbort);
          resolve(true);
        },
        (err) => {
          if (done) return;
          done = true;
          signal.removeEventListener?.('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  async function loadHistory(page, size = 20, { signal } = {}) {
    return signal
      ? request('/ai/conversations' + query({ page, size }), { signal })
      : request('/ai/conversations' + query({ page, size }));
  }

  async function loadSnapshot(
    id,
    { expectedQuestion = null, knownLastMessage = null, knownCount = null, signal } = {},
  ) {
    const reqArgs = signal ? [{ signal }] : [];
    const [history, proposals] = await Promise.all([
      request(conversationPath(id, '/messages'), ...reqArgs),
      request(conversationPath(id, '/proposals'), ...reqArgs),
    ]);
    const messageHistory = Array.isArray(history)
      ? history.filter((item) => item && typeof item === 'object')
      : [];
    if (!hasExpectedAnswer(messageHistory, expectedQuestion, knownLastMessage, knownCount))
      return false;
    const proposalList = Array.isArray(proposals)
      ? proposals.filter((item) => item && typeof item === 'object')
      : [];
    return {
      id,
      messages: messageHistory,
      proposal: proposalList.find((item) => item.status === 'PENDING') || null,
    };
  }

  async function recoverAfterDisconnect({
    id,
    signal,
    isCurrent = () => true,
    expectedQuestion = null,
    knownLastMessage = null,
    knownCount = null,
    onCancelRequested,
  }) {
    if (!id) return false;
    if (!isCurrent() || signal?.aborted) return true;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (!isCurrent() || signal?.aborted) return true;
      let status;
      try {
        status = await request(
          conversationPath(id, '/turn/status'),
          signal ? { timeoutMs: 5000, signal } : { timeoutMs: 5000 },
        );
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted || !isCurrent()) return true;
        if (!['NETWORK', 'TIMEOUT', 'RESPONSE'].includes(error?.code)) return false;
        await sleepWithSignal(500, signal);
        continue;
      }
      if (!isCurrent() || signal?.aborted) return true;
      if (status?.status === 'CANCEL_REQUESTED') {
        onCancelRequested?.();
        await sleepWithSignal(500, signal);
        continue;
      }
      if (status?.status === 'IDLE') {
        try {
          const snapshot = await loadSnapshot(id, {
            expectedQuestion,
            knownLastMessage,
            knownCount,
            signal,
          });
          if (!isCurrent() || signal?.aborted) return true;
          return snapshot;
        } catch (error) {
          if (error?.name === 'AbortError' || signal?.aborted || !isCurrent()) return true;
          if (!['NETWORK', 'TIMEOUT', 'RESPONSE'].includes(error?.code)) return false;
          await sleepWithSignal(500, signal);
          continue;
        }
      }
      await sleepWithSignal(500, signal);
    }
    // 后端仍在执行时保留页面上的待处理用户消息，避免短暂断线被误显示为空轮次。
    return true;
  }

  async function cancelTurn(id) {
    return request(conversationPath(id, '/turn/cancel'), { method: 'POST' });
  }

  async function streamTurn({
    question,
    conversationId = null,
    signal,
    isCurrent = () => true,
    recoverOnStreamError = false,
    knownLastMessage = null,
    knownCount = null,
    onConversationId,
    onStage,
    onProgress,
    onProposalPreview,
    onUiPatch,
    onDelta,
    onReset,
    onCompleted,
    onCancelled,
  }) {
    let activeConversationId = conversationId || null;
    let completed = false;
    let cancelled = false;
    let abandoned = false;
    let streamedText = '';
    let latestPreview = null;
    let activeRevision = 1;
    const streamNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const streamTelemetry = {
      streamStartMs: streamNow(),
      firstTextMs: null,
      firstUiPatchMs: null,
      completedMs: null,
      uiPatchCount: 0,
    };
    const extractRevision = (payload, data) => {
      const raw = payload?.revision ?? data?.revision;
      return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : null;
    };
    const turnController = new AbortController();
    const forwardAbort = () => turnController.abort();
    signal?.addEventListener?.('abort', forwardAbort, { once: true });
    if (signal?.aborted) turnController.abort();

    try {
      await streamRequest('/ai/chat/stream', {
        signal: turnController.signal,
        body: { question, conversationId: conversationId || null },
        onEvent: async (event, payload) => {
          if (!isCurrent() || signal?.aborted) {
            abandoned = true;
            turnController.abort();
            return;
          }
          // 终态（completed / cancelled）之后拒绝一切迟到非终态事件，防止污染已收口 UI。
          if (completed || cancelled) return;
          const safePayload =
            payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
          const safeData =
            safePayload.data &&
            typeof safePayload.data === 'object' &&
            !Array.isArray(safePayload.data)
              ? safePayload.data
              : null;
          const rawId = safePayload.conversationId || safeData?.conversationId;
          if (typeof rawId === 'string' && rawId.trim()) {
            activeConversationId = rawId.trim();
            if (isCurrent() && !signal?.aborted) onConversationId?.(activeConversationId);
          }
          const incomingRevision = extractRevision(safePayload, safeData);
          if (event === 'stage') {
            const nextStage = String(safeData?.stage ?? safePayload.stage ?? '');
            if (isCurrent() && !signal?.aborted) onStage?.(nextStage, guideStageLabel(nextStage));
          } else if (event === 'progress') {
            const rawBytes = Number(safeData?.bytes ?? safePayload.bytes ?? 0);
            const safeBytes = Number.isFinite(rawBytes) && rawBytes >= 0 ? rawBytes : 0;
            if (isCurrent() && !signal?.aborted) onProgress?.(safeBytes);
          } else if (event === 'proposal_preview') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            latestPreview = normalizeProposalPreview(safePayload);
            if (isCurrent() && !signal?.aborted) onProposalPreview?.(latestPreview);
          } else if (event === 'ui_patch') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            if (incomingRevision !== null && incomingRevision > activeRevision) {
              activeRevision = incomingRevision;
            }
            const rawPatch = safeData || safePayload;
            const rawOps = Array.isArray(rawPatch?.ops) ? rawPatch.ops : [];
            const patchSeqRaw = Number(
              safePayload.seq ?? rawPatch?.seq ?? streamTelemetry.uiPatchCount + 1,
            );
            const normalizedPatch = {
              surfaceId:
                typeof rawPatch?.surfaceId === 'string' && rawPatch.surfaceId.trim()
                  ? rawPatch.surfaceId.trim()
                  : 'guide-live',
              revision: incomingRevision ?? activeRevision,
              baseRevision:
                typeof rawPatch?.baseRevision === 'number' ? rawPatch.baseRevision : undefined,
              seq:
                Number.isInteger(patchSeqRaw) && patchSeqRaw >= 1
                  ? patchSeqRaw
                  : streamTelemetry.uiPatchCount + 1,
              reset: rawPatch?.reset === true,
              final: rawPatch?.final === true,
              ops: rawOps,
            };
            streamTelemetry.uiPatchCount += 1;
            if (streamTelemetry.firstUiPatchMs === null) {
              streamTelemetry.firstUiPatchMs = streamNow();
            }
            if (isCurrent() && !signal?.aborted) onUiPatch?.(normalizedPatch);
          } else if (event === 'reset') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            activeRevision =
              incomingRevision !== null
                ? Math.max(activeRevision, incomingRevision)
                : activeRevision + 1;
            const replacementText = String(
              safeData?.replacementText ??
                safePayload.replacementText ??
                safeData?.text ??
                safePayload.text ??
                '',
            );
            const clearPreview =
              safeData?.clearPreview !== undefined
                ? safeData.clearPreview !== false
                : safePayload.clearPreview !== false;
            const reason = String(safeData?.reason ?? safePayload.reason ?? 'STREAM_RECONCILED');
            streamedText = replacementText;
            if (clearPreview) latestPreview = null;
            if (isCurrent() && !signal?.aborted) {
              onReset?.({
                streamedText,
                replacementText,
                clearPreview,
                reason,
                revision: activeRevision,
              });
            }
          } else if (event === 'delta') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            if (incomingRevision !== null && incomingRevision > activeRevision) {
              activeRevision = incomingRevision;
            }
            const legacyReset = safeData?.reset === true || safePayload.reset === true;
            if (legacyReset) {
              activeRevision =
                incomingRevision !== null
                  ? Math.max(activeRevision, incomingRevision)
                  : activeRevision + 1;
              const replacementText = String(safeData?.text ?? safePayload.text ?? '');
              const clearPreview =
                safeData?.clearPreview !== undefined
                  ? safeData.clearPreview !== false
                  : safePayload.clearPreview !== false;
              const reason = String(safeData?.reason ?? safePayload.reason ?? 'LEGACY_DELTA_RESET');
              streamedText = replacementText;
              if (clearPreview) latestPreview = null;
              if (isCurrent() && !signal?.aborted) {
                if (onReset) {
                  onReset({
                    streamedText,
                    replacementText,
                    clearPreview,
                    reason,
                    revision: activeRevision,
                  });
                } else if (replacementText) {
                  onDelta?.(replacementText, streamedText);
                }
              }
              return;
            }
            const chunk = String(safeData?.text ?? safePayload.text ?? '');
            if (chunk && isCurrent() && !signal?.aborted) {
              if (streamTelemetry.firstTextMs === null) {
                streamTelemetry.firstTextMs = streamNow();
              }
              streamedText += chunk;
              onDelta?.(chunk, streamedText);
            }
          } else if (event === 'completed') {
            completed = true;
            streamTelemetry.completedMs = streamNow();
            const reconciled = reconcileStreamedAnswer(streamedText, safeData || {});
            if (isCurrent() && !signal?.aborted) {
              await onCompleted?.(reconciled.answerPayload, {
                streamedText,
                overridden: reconciled.overridden,
                preview: latestPreview,
                telemetry: { ...streamTelemetry },
              });
            }
          } else if (event === 'cancelled') {
            cancelled = true;
            if (isCurrent() && !signal?.aborted) onCancelled?.();
          } else if (event === 'failed') {
            throw failedEventError(safePayload);
          }
        },
      });
    } catch (err) {
      if (abandoned && !signal?.aborted) {
        return { conversationId: activeConversationId, completed: false, cancelled: false };
      }
      if (err && typeof err === 'object' && activeConversationId && !err.conversationId) {
        err.conversationId = activeConversationId;
      }
      if (
        recoverOnStreamError &&
        activeConversationId &&
        ['NETWORK', 'RESPONSE'].includes(err?.code) &&
        isCurrent() &&
        !signal?.aborted
      ) {
        const snapshot = await recoverAfterDisconnect({
          id: activeConversationId,
          signal,
          isCurrent,
          expectedQuestion: question,
          knownLastMessage,
          knownCount,
        });
        if (snapshot && snapshot !== true && isCurrent() && !signal?.aborted) {
          return {
            conversationId: activeConversationId,
            completed: true,
            cancelled: false,
            recoveredSnapshot: snapshot,
          };
        }
        if (!isCurrent()) {
          return { conversationId: activeConversationId, completed: false, cancelled: false };
        }
      }
      throw err;
    } finally {
      signal?.removeEventListener?.('abort', forwardAbort);
    }

    if (abandoned || !isCurrent()) {
      return { conversationId: activeConversationId, completed: false, cancelled: false };
    }
    if (!completed && !cancelled) {
      const err = disconnectedError();
      if (activeConversationId) err.conversationId = activeConversationId;
      if (recoverOnStreamError && activeConversationId && isCurrent() && !signal?.aborted) {
        const snapshot = await recoverAfterDisconnect({
          id: activeConversationId,
          signal,
          isCurrent,
          expectedQuestion: question,
          knownLastMessage,
          knownCount,
        });
        if (snapshot && snapshot !== true && isCurrent() && !signal?.aborted) {
          return {
            conversationId: activeConversationId,
            completed: true,
            cancelled: false,
            recoveredSnapshot: snapshot,
          };
        }
        if (!isCurrent()) {
          return { conversationId: activeConversationId, completed: false, cancelled: false };
        }
      }
      throw err;
    }
    if (onUiPatch) {
      return {
        conversationId: activeConversationId,
        completed,
        cancelled,
        telemetry: { ...streamTelemetry },
      };
    }
    return { conversationId: activeConversationId, completed, cancelled };
  }

  return { loadHistory, loadSnapshot, recoverAfterDisconnect, cancelTurn, streamTurn };
}
