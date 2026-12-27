/**
 * AI 导购流式协议 v2 强类型客户端（CR-02 / Phase 4B.2）：
 * - 严格建模 schemaVersion=2、单调递增 revision、event: reset（clearPreview + replacementText + reason）与断线恢复契约。
 * - 复用底层 guide-conversation.js 传输引擎，对外提供 TypeScript 严格类型边界。
 */
import type { ChatResponse, ProposalItem, Citation } from './api-types';
import type { GenUiBlock } from '../components/genui/types';
import { stream as defaultStreamRequest } from './api.js';
import {
  createGuideConversationTransport,
  failedEventError,
  guideStageLabel,
  normalizeMessageBlocks,
  normalizeProposalPreview,
  normalizeStageEvent,
  normalizeUiState as baseNormalizeUiState,
  reconcileStreamedAnswer,
  stripLeakedGenUiDirectives,
} from './guide-conversation.js';
import { sanitizeCanvasVariables } from './guide-workspace.js';

export const AI_STREAM_SCHEMA_VERSION = 2 as const;

export type AiCanvasTab = 'proposal' | 'compare' | 'bag' | 'detail';

export interface AiUiState {
  selectedSkuIds: string[];
  itemQuantities: Record<string, number>;
  activeCanvasTab: AiCanvasTab | null;
  canvasVariables?: Record<string, string>;
}

export type UiStatePayload = AiUiState;

export interface AiStreamStageEvent {
  stage: string;
  label: string;
  detail: string | null;
  candidateCount: number | null;
  merchantCount: number | null;
}

export interface AiStreamResetEvent {
  schemaVersion: 2;
  revision: number;
  clearPreview: boolean;
  replacementText: string;
  replacementBlocks?: GenUiBlock[];
  streamedText: string;
  reason: string;
}

export interface AiStreamPreviewEvent {
  conversationId: string | null;
  proposalId: string | null;
  items: ProposalItem[];
  citations: Citation[];
  expiresAt: string | null;
  verificationStage: string;
  commitReady: boolean;
}

export interface AiStreamErrorEvent {
  schemaVersion?: number;
  seq?: number;
  revision?: number;
  conversationId?: string | null;
  code?: string;
  info?: string;
  errorCode?: string;
  errorMessage?: string;
  traceId?: string | null;
}

export interface AiStreamTurnOptions {
  question: string;
  conversationId?: string | null;
  uiState?: Partial<AiUiState> | null;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  recoverOnStreamError?: boolean;
  knownLastMessage?: { id?: string; role: string; content: string } | null;
  knownCount?: number | null;
  onConversationId?: (conversationId: string) => void;
  onStage?: (stage: string, label: string, meta?: AiStreamStageEvent) => void;
  onProgress?: (bytes: number) => void;
  onProposalPreview?: (preview: AiStreamPreviewEvent) => void;
  onDelta?: (chunk: string, accumulated: string) => void;
  onReset?: (event: AiStreamResetEvent) => void;
  onBlocksChange?: (blocks: GenUiBlock[]) => void;
  onBlockEvent?: (event: string, data: Record<string, unknown>, blocks: GenUiBlock[]) => void;
  onThoughtDelta?: (chunk: string, accumulated: string) => void;
  onToolCall?: (event: { callId: string; tool: string; label: string }) => void;
  onToolResult?: (event: {
    callId: string;
    tool: string;
    summary: string;
    durationMs?: number;
    status: string;
  }) => void;
  onArtifactDelta?: (event: {
    draftId: string | null;
    artifactType: string;
    payload: Record<string, unknown>;
  }) => void;
  onArtifactLocked?: (event: {
    draftId: string | null;
    artifactType: string;
    payload: Record<string, unknown>;
  }) => void;
  onCompleted?: (
    answerPayload: ChatResponse & { blocks?: GenUiBlock[] | null },
    meta: {
      streamedText: string;
      overridden: boolean;
      preview: AiStreamPreviewEvent | null;
      blocks?: GenUiBlock[];
    },
  ) => void | Promise<void>;
  onCancelled?: () => void;
}

export interface AiStreamRecoverOptions {
  id: string;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  expectedQuestion?: string | null;
  knownLastMessage?: { id?: string; role: string; content: string } | null;
  knownCount?: number | null;
  onCancelRequested?: () => void;
}

export interface AiStreamTurnResult {
  conversationId: string | null;
  completed: boolean;
  cancelled: boolean;
  recoveredSnapshot?: unknown;
}

export interface AiStreamClient {
  readonly schemaVersion: 2;
  streamTurn: (options: AiStreamTurnOptions) => Promise<AiStreamTurnResult>;
  cancelTurn: (conversationId: string) => Promise<unknown>;
  recoverAfterDisconnect: (options: AiStreamRecoverOptions) => Promise<unknown>;
  loadHistory: (
    page: number,
    size?: number,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  loadSnapshot: (
    conversationId: string,
    options?: {
      expectedQuestion?: string | null;
      knownLastMessage?: { id?: string; role: string; content: string } | null;
      knownCount?: number | null;
      signal?: AbortSignal;
    },
  ) => Promise<unknown>;
  loadUserMemory?: (options?: { signal?: AbortSignal }) => Promise<unknown>;
  deleteUserMemoryItem?: (field: string, value?: string) => Promise<unknown>;
  clearUserMemory?: () => Promise<unknown>;
}

export interface AiStreamClientDeps {
  request?: (...args: unknown[]) => Promise<unknown>;
  streamRequest?: (...args: unknown[]) => Promise<unknown>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

/**
 * 将底层 reset 回调载荷归一化为严格的 v2 AiStreamResetEvent。
 */
export function normalizeAiStreamReset(
  raw: Partial<AiStreamResetEvent> | null | undefined,
): AiStreamResetEvent {
  const revision =
    typeof raw?.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 1
      ? raw.revision
      : 2;
  const replacementText = String(raw?.replacementText ?? raw?.streamedText ?? '');
  const normalized: AiStreamResetEvent = {
    schemaVersion: AI_STREAM_SCHEMA_VERSION,
    revision,
    clearPreview: raw?.clearPreview !== false,
    replacementText,
    streamedText: replacementText,
    reason:
      typeof raw?.reason === 'string' && raw.reason.trim()
        ? raw.reason.trim()
        : 'STREAM_RECONCILED',
  };
  if (Array.isArray(raw?.replacementBlocks)) {
    normalized.replacementBlocks = raw.replacementBlocks;
  }
  return normalized;
}

/**
 * 归一化前端画布双向同步状态（uiState），在保留底层 3 字段白名单的基础上透传消毒后的 canvasVariables。
 */
export function normalizeUiState(
  rawUiState: Partial<AiUiState> | Record<string, unknown> | null | undefined,
): AiUiState | null {
  const base = baseNormalizeUiState(rawUiState) as AiUiState | null;
  if (!base) return null;
  const canvasVariables: Record<string, string> = sanitizeCanvasVariables(
    (rawUiState as Partial<AiUiState> | null | undefined)?.canvasVariables,
  );
  return Object.keys(canvasVariables).length > 0 ? { ...base, canvasVariables } : base;
}

export function createAiStreamClient(deps: AiStreamClientDeps = {}): AiStreamClient {
  const transport = createGuideConversationTransport(deps as Record<string, unknown>);
  const baseStream = deps.streamRequest ?? defaultStreamRequest;
  return {
    schemaVersion: AI_STREAM_SCHEMA_VERSION,
    streamTurn(options: AiStreamTurnOptions) {
      const { onReset, ...rest } = options;
      const sanitizedCanvasVars: Record<string, string> = sanitizeCanvasVariables(
        options.uiState?.canvasVariables,
      );
      const hasCanvasVars = Object.keys(sanitizedCanvasVars).length > 0;
      const activeTransport = hasCanvasVars
        ? createGuideConversationTransport({
            ...(deps as Record<string, unknown>),
            streamRequest: async (path: string, reqOpts: Record<string, unknown> = {}) => {
              const rawBody =
                reqOpts && typeof reqOpts.body === 'object' && reqOpts.body !== null
                  ? (reqOpts.body as Record<string, unknown>)
                  : null;
              if (path === '/ai/chat/stream' && rawBody) {
                const existingUiState =
                  rawBody.uiState && typeof rawBody.uiState === 'object'
                    ? (rawBody.uiState as Record<string, unknown>)
                    : { selectedSkuIds: [], itemQuantities: {}, activeCanvasTab: null };
                await baseStream(path, {
                  ...reqOpts,
                  body: {
                    ...rawBody,
                    uiState: {
                      ...existingUiState,
                      canvasVariables: sanitizedCanvasVars,
                    },
                  },
                });
                return;
              }
              await baseStream(path, reqOpts);
            },
          } as Record<string, unknown>)
        : transport;
      return activeTransport.streamTurn({
        ...rest,
        onReset: onReset
          ? (rawEvent: Partial<AiStreamResetEvent>) => {
              onReset(normalizeAiStreamReset(rawEvent));
            }
          : undefined,
      } as unknown as Parameters<typeof transport.streamTurn>[0]) as Promise<AiStreamTurnResult>;
    },
    cancelTurn(conversationId: string) {
      return transport.cancelTurn(conversationId);
    },
    recoverAfterDisconnect(options: AiStreamRecoverOptions) {
      return transport.recoverAfterDisconnect(
        options as unknown as Parameters<typeof transport.recoverAfterDisconnect>[0],
      );
    },
    loadHistory(page: number, size = 20, options?: { signal?: AbortSignal }) {
      return transport.loadHistory(page, size, options);
    },
    loadSnapshot(conversationId: string, options = {}) {
      return transport.loadSnapshot(
        conversationId,
        options as unknown as Parameters<typeof transport.loadSnapshot>[1],
      );
    },
    loadUserMemory(options?: { signal?: AbortSignal }) {
      return transport.loadUserMemory(options);
    },
    deleteUserMemoryItem(field: string, value = '') {
      return transport.deleteUserMemoryItem(field, value);
    },
    clearUserMemory() {
      return transport.clearUserMemory();
    },
  };
}

export {
  failedEventError,
  guideStageLabel,
  normalizeMessageBlocks,
  normalizeProposalPreview,
  normalizeStageEvent,
  reconcileStreamedAnswer,
  sanitizeCanvasVariables,
  stripLeakedGenUiDirectives,
};
