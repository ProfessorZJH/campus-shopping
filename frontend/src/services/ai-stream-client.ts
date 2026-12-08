/**
 * AI 导购流式协议 v2 强类型客户端（CR-02 / Phase 4B.2）：
 * - 严格建模 schemaVersion=2、单调递增 revision、event: reset（clearPreview + replacementText + reason）与断线恢复契约。
 * - 复用底层 guide-conversation.js 传输引擎，对外提供 TypeScript 严格类型边界。
 */
import type { ChatResponse, ProposalItem, Citation } from './api-types';
import {
  createGuideConversationTransport,
  guideStageLabel,
  normalizeProposalPreview,
  reconcileStreamedAnswer,
} from './guide-conversation.js';

export const AI_STREAM_SCHEMA_VERSION = 2 as const;

export interface AiStreamResetEvent {
  schemaVersion: 2;
  revision: number;
  clearPreview: boolean;
  replacementText: string;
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

export interface AiStreamTurnOptions {
  question: string;
  conversationId?: string | null;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  recoverOnStreamError?: boolean;
  knownLastMessage?: { id?: string; role: string; content: string } | null;
  knownCount?: number | null;
  onConversationId?: (conversationId: string) => void;
  onStage?: (stage: string, label: string) => void;
  onProgress?: (bytes: number) => void;
  onProposalPreview?: (preview: AiStreamPreviewEvent) => void;
  onDelta?: (chunk: string, accumulated: string) => void;
  onReset?: (event: AiStreamResetEvent) => void;
  onCompleted?: (
    answerPayload: ChatResponse,
    meta: { streamedText: string; overridden: boolean; preview: AiStreamPreviewEvent | null },
  ) => void | Promise<void>;
  onCancelled?: () => void;
}

export interface AiStreamClient {
  readonly schemaVersion: 2;
  streamTurn: (options: AiStreamTurnOptions) => Promise<{
    conversationId: string | null;
    completed: boolean;
    cancelled: boolean;
    recovered?: unknown;
  }>;
  cancelTurn: (conversationId: string) => Promise<unknown>;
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
  return {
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
}

export function createAiStreamClient(deps: AiStreamClientDeps = {}): AiStreamClient {
  const transport = createGuideConversationTransport(deps as Record<string, unknown>);
  return {
    schemaVersion: AI_STREAM_SCHEMA_VERSION,
    streamTurn(options: AiStreamTurnOptions) {
      const { onReset, ...rest } = options;
      return transport.streamTurn({
        ...rest,
        onReset: onReset
          ? (rawEvent: Partial<AiStreamResetEvent>) => {
              onReset(normalizeAiStreamReset(rawEvent));
            }
          : undefined,
      } as unknown as Parameters<typeof transport.streamTurn>[0]) as Promise<{
        conversationId: string | null;
        completed: boolean;
        cancelled: boolean;
        recovered?: unknown;
      }>;
    },
    cancelTurn(conversationId: string) {
      return transport.cancelTurn(conversationId);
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
  };
}

export { guideStageLabel, normalizeProposalPreview, reconcileStreamedAnswer };
