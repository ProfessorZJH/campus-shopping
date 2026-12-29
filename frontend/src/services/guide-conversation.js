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

const VALID_CANVAS_TABS = new Set(['proposal', 'compare', 'bag', 'detail']);

export const CANVAS_VARIABLE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,23}$/;

const FORBIDDEN_VARIABLE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CANVAS_VARIABLE_KEY_ALIASES = Object.freeze({
  预算上限: 'budget',
  总预算上限: 'budget',
  本轮预算上限: 'budget',
  同行人数: 'people',
  人数: 'people',
  拟入睡时间: 'sleepHour',
});

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/g;

/**
 * 消毒 OpenUI / 画布交互变量，输出严格白名单 `Record<string, string>`：
 * - 最多 12 个键；
 * - 允许剥离单前导 `$`（如 `$sleepHour` -> `sleepHour`）与已知中文别名，并严格校验 `/^[A-Za-z][A-Za-z0-9_]{0,23}$/`；
 * - 仅接受标量值（string / finite number / boolean），剔除控制字符并裁剪至 <= 24 字符。
 * @param {unknown} rawVariables
 * @returns {Record<string, string>}
 */
export function sanitizeCanvasVariables(rawVariables) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!rawVariables || typeof rawVariables !== 'object' || Array.isArray(rawVariables)) {
    return out;
  }
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(rawVariables)) {
    if (count >= 12) break;
    const trimmedKey = String(rawKey || '').trim();
    if (!trimmedKey) continue;
    const aliasedKey = Object.prototype.hasOwnProperty.call(CANVAS_VARIABLE_KEY_ALIASES, trimmedKey)
      ? CANVAS_VARIABLE_KEY_ALIASES[trimmedKey]
      : trimmedKey.startsWith('$')
        ? trimmedKey.slice(1)
        : trimmedKey;
    if (
      !aliasedKey ||
      FORBIDDEN_VARIABLE_KEYS.has(aliasedKey) ||
      !CANVAS_VARIABLE_KEY_RE.test(aliasedKey)
    ) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(out, aliasedKey)) continue;

    let scalar = '';
    if (typeof rawVal === 'string') {
      scalar = rawVal;
    } else if (typeof rawVal === 'number') {
      if (!Number.isFinite(rawVal)) continue;
      scalar = String(rawVal);
    } else if (typeof rawVal === 'boolean') {
      scalar = rawVal ? 'true' : 'false';
    } else {
      continue;
    }

    const cleaned = scalar.replace(CONTROL_CHARS_RE, '').trim().slice(0, 24);
    if (!cleaned) continue;
    out[aliasedKey] = cleaned;
    count += 1;
  }
  return out;
}

/**
 * 归一化前端画布双向同步状态（uiState），确保字段符合后端白名单与条数限制。
 * 仅当存在非空合法 canvasVariables 时附加该字段，保持空变量场景下 3 字段契约不变。
 */
export function normalizeUiState(rawUiState) {
  if (!rawUiState || typeof rawUiState !== 'object' || Array.isArray(rawUiState)) {
    return null;
  }
  const selectedSkuIds = [];
  const seen = new Set();
  if (Array.isArray(rawUiState.selectedSkuIds)) {
    for (const raw of rawUiState.selectedSkuIds) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      selectedSkuIds.push(id);
      if (selectedSkuIds.length >= 20) break;
    }
  }
  const itemQuantities = {};
  if (
    rawUiState.itemQuantities &&
    typeof rawUiState.itemQuantities === 'object' &&
    !Array.isArray(rawUiState.itemQuantities)
  ) {
    let count = 0;
    for (const [k, v] of Object.entries(rawUiState.itemQuantities)) {
      const id = String(k || '').trim();
      const qty = Math.trunc(Number(v));
      if (!id || !seen.has(id) || !Number.isFinite(qty) || qty < 1) continue;
      itemQuantities[id] = Math.min(99, qty);
      count += 1;
      if (count >= 20) break;
    }
  }
  const rawTab = String(rawUiState.activeCanvasTab || '').trim();
  const activeCanvasTab = VALID_CANVAS_TABS.has(rawTab) ? rawTab : null;
  const canvasVariables = sanitizeCanvasVariables(rawUiState.canvasVariables);
  return Object.keys(canvasVariables).length > 0
    ? { selectedSkuIds, itemQuantities, activeCanvasTab, canvasVariables }
    : { selectedSkuIds, itemQuantities, activeCanvasTab };
}

/**
 * 归一化 SSE stage 事件，兼容旧版仅 stage 字段以及新版 detail / candidateCount / merchantCount 实况字段。
 */
export function normalizeStageEvent(payload, data = null) {
  const safePayload =
    payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const safeData = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  const stage = String(safeData?.stage ?? safePayload.stage ?? '').trim();
  const rawDetail =
    typeof safeData?.detail === 'string'
      ? safeData.detail.trim()
      : typeof safePayload.detail === 'string'
        ? safePayload.detail.trim()
        : '';
  const rawCand = safeData?.candidateCount ?? safePayload.candidateCount;
  const rawMerch = safeData?.merchantCount ?? safePayload.merchantCount;
  const candidateCount =
    typeof rawCand === 'number' && Number.isFinite(rawCand) && rawCand >= 0
      ? Math.trunc(rawCand)
      : null;
  const merchantCount =
    typeof rawMerch === 'number' && Number.isFinite(rawMerch) && rawMerch >= 0
      ? Math.trunc(rawMerch)
      : null;
  return {
    stage,
    label: guideStageLabel(stage),
    detail: rawDetail || null,
    candidateCount,
    merchantCount,
  };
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

const GENUI_DIRECTIVE_BLOCK_RE =
  /:::\s*(?:ui\[)?(?:proposal_cards|compare_matrix|budget_meter|clarify_selector|citation_cards|order_status|intelligent_ui)(?:\])?[\s\S]*?:::/g;
const GENUI_DIRECTIVE_UNCLOSED_RE =
  /:::\s*(?:ui\[)?(?:proposal_cards|compare_matrix|budget_meter|clarify_selector|citation_cards|order_status|intelligent_ui)(?:\])?[\s\S]*$/g;

/**
 * 防御性清洗残留或格式异常的 :::...::: GenUI 原始指令，避免原始 JSON 泄露到学生对话气泡。
 */
export function stripLeakedGenUiDirectives(text) {
  const raw = String(text ?? '');
  if (!raw.includes(':::')) return raw;
  return raw
    .replace(GENUI_DIRECTIVE_BLOCK_RE, '')
    .replace(GENUI_DIRECTIVE_UNCLOSED_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeMessageBlocks(rawBlocks, fallbackText = '') {
  const list = Array.isArray(rawBlocks) ? rawBlocks : [];
  const normalized = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (raw.status === 'dropped') continue;
    const kind = raw.kind === 'ui' ? 'ui' : 'markdown';
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `blk-${i}`;
    if (kind === 'ui') {
      const component =
        typeof raw.component === 'string' && raw.component.trim() ? raw.component.trim() : null;
      if (!component) continue;
      normalized.push({
        id,
        index: typeof raw.index === 'number' ? raw.index : i,
        kind: 'ui',
        component,
        status: raw.status === 'skeleton' ? 'skeleton' : 'hydrated',
        text: '',
        props:
          raw.props && typeof raw.props === 'object' && !Array.isArray(raw.props)
            ? { ...raw.props }
            : {},
        commitReady: raw.commitReady === true || raw.props?.commitReady === true,
      });
    } else {
      const text = stripLeakedGenUiDirectives(typeof raw.text === 'string' ? raw.text : '');
      if (!text.trim() && raw.status !== 'streaming') continue;
      normalized.push({
        id,
        index: typeof raw.index === 'number' ? raw.index : i,
        kind: 'markdown',
        component: null,
        status: raw.status === 'streaming' ? 'streaming' : 'done',
        text,
        props: null,
      });
    }
  }
  const cleanFallback = stripLeakedGenUiDirectives(
    typeof fallbackText === 'string' ? fallbackText : '',
  );
  if (!normalized.length && cleanFallback.trim()) {
    normalized.push({
      id: 'blk-md-0',
      index: 0,
      kind: 'markdown',
      component: null,
      status: 'done',
      text: cleanFallback,
      props: null,
    });
  }
  return normalized;
}

export function reconcileStreamedAnswer(streamedText, completedPayload) {
  const draft = stripLeakedGenUiDirectives(String(streamedText ?? ''));
  const base = completedPayload && typeof completedPayload === 'object' ? completedPayload : {};
  const explicit = typeof base.answer === 'string' ? stripLeakedGenUiDirectives(base.answer) : '';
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

export function failedEventError(payload) {
  const code =
    payload?.code ||
    payload?.errorCode ||
    payload?.data?.code ||
    payload?.data?.errorCode ||
    'AI0001';
  const rawMsg =
    payload?.info ??
    payload?.errorMessage ??
    payload?.data?.info ??
    payload?.data?.errorMessage ??
    payload?.message ??
    payload?.data?.message ??
    '';
  const serverMessage = typeof rawMsg === 'string' ? rawMsg.trim() : '';
  const traceId = String(payload?.traceId || payload?.data?.traceId || '').trim();
  const err = new Error(serverMessage || '智能服务暂不可用，请稍后重试');
  err.code = code;
  if (serverMessage) {
    err.serverMessage = serverMessage;
  }
  if (traceId) {
    err.traceId = traceId;
  }
  return err;
}

function disconnectedError() {
  return Object.assign(new Error('流式连接中断，请稍后重试'), { code: 'NETWORK' });
}

function extractAssistantMessageProposalIds(msg) {
  if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') return [];
  const ids = [];
  const pushId = (raw) => {
    const clean = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  pushId(msg.proposalSnapshot?.proposalId);
  pushId(msg.proposalId);
  if (Array.isArray(msg.blocks)) {
    for (const b of msg.blocks) {
      if (b && b.kind === 'ui' && b.component === 'proposal_cards' && b.status !== 'dropped') {
        pushId(b.props?.proposalId);
      }
    }
  }
  return ids;
}

/**
 * 按会话时间顺序选出最新提案（禁止跳过较新的 CONFIRMED / EXPIRED / REJECTED 提案去复活旧轮次 PENDING 提案）。
 */
export function selectActiveConversationProposal(proposalList, messages = []) {
  const proposals = Array.isArray(proposalList)
    ? proposalList.filter((item) => item && typeof item === 'object')
    : [];
  if (!proposals.length) return null;

  const byId = new Map();
  for (const item of proposals) {
    const id = String(item.id || item.proposalId || '').trim();
    if (id && !byId.has(id)) byId.set(id, item);
  }

  const msgs = Array.isArray(messages) ? messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const pids = extractAssistantMessageProposalIds(msgs[i]);
    for (const pid of pids) {
      if (byId.has(pid)) return byId.get(pid);
    }
  }

  let latestByTime = null;
  let latestTs = -Infinity;
  for (const item of proposals) {
    if (!item.createdAt) continue;
    const ts = Date.parse(item.createdAt);
    if (Number.isFinite(ts) && ts > latestTs) {
      latestTs = ts;
      latestByTime = item;
    }
  }
  if (latestByTime) return latestByTime;

  return proposals[0] || null;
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
      proposal: selectActiveConversationProposal(proposalList, messageHistory),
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
    uiState = null,
    signal,
    isCurrent = () => true,
    recoverOnStreamError = false,
    knownLastMessage = null,
    knownCount = null,
    onConversationId,
    onStage,
    onProgress,
    onProposalPreview,
    onDelta,
    onReset,
    onBlocksChange,
    onBlockEvent,
    onThoughtDelta,
    onToolCall,
    onToolResult,
    onArtifactDelta,
    onArtifactLocked,
    onCompleted,
    onCancelled,
  }) {
    let activeConversationId = conversationId || null;
    let completed = false;
    let cancelled = false;
    let abandoned = false;
    let streamedText = '';
    let streamedThought = '';
    let latestPreview = null;
    let activeRevision = 1;
    let seenBlockEvents = false;
    let seenLegacyDelta = false;
    let blocks = [];
    const cloneBlocks = () =>
      blocks.map((b) => ({
        ...b,
        props: b.props ? { ...b.props } : b.props,
      }));
    const emitBlocksSnapshot = () => {
      if (isCurrent() && !signal?.aborted) {
        onBlocksChange?.(cloneBlocks());
      }
    };
    const upsertBlock = (incoming) => {
      const idx = blocks.findIndex((b) => b.id === incoming.id);
      if (idx >= 0) {
        blocks[idx] = { ...blocks[idx], ...incoming };
      } else {
        blocks.push(incoming);
      }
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
      const normalizedUiState = normalizeUiState(uiState);
      const requestBody = normalizedUiState
        ? { question, conversationId: conversationId || null, uiState: normalizedUiState }
        : { question, conversationId: conversationId || null };
      await streamRequest('/ai/chat/stream', {
        signal: turnController.signal,
        body: requestBody,
        onEvent: async (event, payload) => {
          if (!isCurrent() || signal?.aborted) {
            abandoned = true;
            turnController.abort();
            return;
          }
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
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            const stageMeta = normalizeStageEvent(safePayload, safeData);
            if (isCurrent() && !signal?.aborted) {
              onStage?.(stageMeta.stage, stageMeta.label, stageMeta);
            }
          } else if (event === 'progress') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            const rawBytes = Number(safeData?.bytes ?? safePayload.bytes ?? 0);
            const safeBytes = Number.isFinite(rawBytes) && rawBytes >= 0 ? rawBytes : 0;
            if (isCurrent() && !signal?.aborted) onProgress?.(safeBytes);
          } else if (event === 'proposal_preview') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            if (incomingRevision !== null && incomingRevision > activeRevision) {
              activeRevision = incomingRevision;
            }
            latestPreview = normalizeProposalPreview(safePayload);
            if (isCurrent() && !signal?.aborted) onProposalPreview?.(latestPreview);
          } else if (
            event === 'block_start' ||
            event === 'block_delta' ||
            event === 'ui_block' ||
            event === 'block_end'
          ) {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            if (incomingRevision !== null && incomingRevision > activeRevision) {
              activeRevision = incomingRevision;
            }
            seenBlockEvents = true;
            const raw = safeData || safePayload;
            const blockId = String(raw.blockId || raw.id || `blk-${blocks.length}`);
            const blockIndex = typeof raw.index === 'number' ? raw.index : blocks.length;
            const kind = raw.kind === 'ui' ? 'ui' : 'markdown';
            const component =
              typeof raw.component === 'string' && raw.component.trim()
                ? raw.component.trim()
                : null;
            const status = String(raw.status || (kind === 'ui' ? 'skeleton' : 'streaming'));
            if (event === 'block_start') {
              upsertBlock({
                id: blockId,
                index: blockIndex,
                kind,
                component,
                status: kind === 'ui' ? 'skeleton' : 'streaming',
                text: '',
                props:
                  raw.props && typeof raw.props === 'object' && !Array.isArray(raw.props)
                    ? { ...raw.props }
                    : kind === 'ui'
                      ? {}
                      : null,
                commitReady: false,
              });
              emitBlocksSnapshot();
            } else if (event === 'block_delta') {
              const chunk = String(raw.text ?? '');
              if (chunk) {
                const existing = blocks.find((b) => b.id === blockId);
                if (existing) {
                  existing.text = `${existing.text || ''}${chunk}`;
                  existing.status = 'streaming';
                } else {
                  blocks.push({
                    id: blockId,
                    index: blockIndex,
                    kind: 'markdown',
                    component: null,
                    status: 'streaming',
                    text: chunk,
                    props: null,
                  });
                }
                if (!seenLegacyDelta) {
                  streamedText = blocks
                    .filter((b) => b && b.kind === 'markdown')
                    .map((b) => b.text || '')
                    .join('\n\n');
                }
                emitBlocksSnapshot();
              }
            } else if (event === 'ui_block') {
              const hydratedProps =
                raw.props && typeof raw.props === 'object' && !Array.isArray(raw.props)
                  ? { ...raw.props }
                  : {};
              upsertBlock({
                id: blockId,
                index: blockIndex,
                kind: 'ui',
                component,
                status: 'hydrated',
                text: '',
                props: hydratedProps,
                commitReady: raw.commitReady === true || hydratedProps.commitReady === true,
              });
              emitBlocksSnapshot();
            } else if (event === 'block_end') {
              if (status === 'dropped') {
                blocks = blocks.filter((b) => b.id !== blockId);
              } else {
                const existing = blocks.find((b) => b.id === blockId);
                if (existing) {
                  existing.status = existing.kind === 'ui' ? 'hydrated' : 'done';
                }
              }
              emitBlocksSnapshot();
            }
            if (isCurrent() && !signal?.aborted) {
              onBlockEvent?.(event, raw, cloneBlocks());
            }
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
            const explicitReplacementBlocks =
              safeData?.replacementBlocks ?? safePayload.replacementBlocks;
            const replacementBlocks = normalizeMessageBlocks(
              explicitReplacementBlocks,
              replacementText,
            );
            streamedText = replacementText;
            seenLegacyDelta = false;
            blocks = replacementBlocks;
            if (clearPreview) latestPreview = null;
            emitBlocksSnapshot();
            if (isCurrent() && !signal?.aborted) {
              const resetEvent = {
                streamedText,
                replacementText,
                clearPreview,
                reason,
                revision: activeRevision,
              };
              if (Array.isArray(explicitReplacementBlocks)) {
                resetEvent.replacementBlocks = cloneBlocks();
              }
              onReset?.(resetEvent);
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
              blocks = normalizeMessageBlocks([], replacementText);
              if (clearPreview) latestPreview = null;
              emitBlocksSnapshot();
              if (isCurrent() && !signal?.aborted) {
                if (onReset) {
                  onReset({
                    streamedText,
                    replacementText,
                    replacementBlocks: cloneBlocks(),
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
              seenLegacyDelta = true;
              streamedText += chunk;
              if (!seenBlockEvents) {
                const existing = blocks.find((b) => b.id === 'blk-md-0');
                if (existing) {
                  existing.text = streamedText;
                  existing.status = 'streaming';
                } else {
                  blocks = [
                    {
                      id: 'blk-md-0',
                      index: 0,
                      kind: 'markdown',
                      component: null,
                      status: 'streaming',
                      text: streamedText,
                      props: null,
                    },
                  ];
                }
                emitBlocksSnapshot();
              }
              onDelta?.(chunk, streamedText);
            }
          } else if (event === 'thought_delta') {
            const chunk = String(safeData?.text ?? safePayload.text ?? '');
            if (chunk && isCurrent() && !signal?.aborted) {
              streamedThought += chunk;
              onThoughtDelta?.(chunk, streamedThought);
            }
          } else if (event === 'tool_call') {
            if (isCurrent() && !signal?.aborted) {
              onToolCall?.({
                callId: String(safeData?.callId ?? safePayload.callId ?? ''),
                tool: String(safeData?.tool ?? safePayload.tool ?? ''),
                label: String(safeData?.label ?? safePayload.label ?? ''),
              });
            }
          } else if (event === 'tool_result') {
            if (isCurrent() && !signal?.aborted) {
              onToolResult?.({
                callId: String(safeData?.callId ?? safePayload.callId ?? ''),
                tool: String(safeData?.tool ?? safePayload.tool ?? ''),
                summary: String(safeData?.summary ?? safePayload.summary ?? ''),
                durationMs:
                  typeof (safeData?.durationMs ?? safePayload.durationMs) === 'number'
                    ? Number(safeData?.durationMs ?? safePayload.durationMs)
                    : undefined,
                status: String(safeData?.status ?? safePayload.status ?? 'ok'),
              });
            }
          } else if (event === 'artifact_delta') {
            if (isCurrent() && !signal?.aborted) {
              const deltaEvent = {
                draftId: safeData?.draftId ?? safePayload.draftId ?? null,
                artifactType: String(safeData?.artifactType ?? safePayload.artifactType ?? ''),
                payload:
                  (safeData?.payload && typeof safeData.payload === 'object'
                    ? safeData.payload
                    : safePayload.payload) || {},
              };
              onArtifactDelta?.(deltaEvent);
            }
          } else if (event === 'artifact_locked') {
            if (isCurrent() && !signal?.aborted) {
              const artEvent = {
                draftId: safeData?.draftId ?? safePayload.draftId ?? null,
                artifactType: String(safeData?.artifactType ?? safePayload.artifactType ?? ''),
                payload:
                  (safeData?.payload && typeof safeData.payload === 'object'
                    ? safeData.payload
                    : safePayload.payload) || {},
              };
              onArtifactLocked?.(artEvent);
            }
          } else if (event === 'answer_delta') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            if (incomingRevision !== null && incomingRevision > activeRevision) {
              activeRevision = incomingRevision;
            }
            const chunk = String(safeData?.text ?? safePayload.text ?? '');
            if (chunk && isCurrent() && !signal?.aborted) {
              seenLegacyDelta = true;
              streamedText += chunk;
              onDelta?.(chunk, streamedText);
            }
          } else if (event === 'completed' || event === 'done') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            completed = true;
            const reconciled = reconcileStreamedAnswer(streamedText, safeData || {});
            const finalBlocks = normalizeMessageBlocks(
              reconciled.answerPayload.blocks,
              reconciled.answer,
            );
            if (isCurrent() && !signal?.aborted) {
              await onCompleted?.(reconciled.answerPayload, {
                streamedText,
                overridden: reconciled.overridden,
                preview: latestPreview,
                blocks: finalBlocks,
              });
            }
          } else if (event === 'cancelled') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
            cancelled = true;
            if (isCurrent() && !signal?.aborted) onCancelled?.();
          } else if (event === 'error' || event === 'failed') {
            if (incomingRevision !== null && incomingRevision < activeRevision) return;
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
    return { conversationId: activeConversationId, completed, cancelled };
  }

  async function loadUserMemory({ signal } = {}) {
    return request('/ai/memory', { method: 'GET', signal });
  }

  async function deleteUserMemoryItem(field, value = '') {
    const qs = query({ field, value });
    return request('/ai/memory/items' + qs, { method: 'DELETE' });
  }

  async function clearUserMemory() {
    return request('/ai/memory', { method: 'DELETE' });
  }

  return {
    loadHistory,
    loadSnapshot,
    recoverAfterDisconnect,
    cancelTurn,
    streamTurn,
    loadUserMemory,
    deleteUserMemoryItem,
    clearUserMemory,
  };
}
