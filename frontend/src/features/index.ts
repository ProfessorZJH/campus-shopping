/**
 * 业务特性域统一出口（Phase 4B 目录收敛）：
 * 导购流式 v2 客户端、离线自提核销缓存与引用视图归一化。
 */
export {
  AI_STREAM_SCHEMA_VERSION,
  createAiStreamClient,
  normalizeAiStreamReset,
  guideStageLabel,
  normalizeProposalPreview,
  reconcileStreamedAnswer,
  type AiStreamClient,
  type AiStreamClientDeps,
  type AiStreamPreviewEvent,
  type AiStreamResetEvent,
  type AiStreamTurnOptions,
} from '../services/ai-stream-client';
export { citationsOf } from '../services/ai-citations';
export {
  getPickupSnapshot,
  listPickupSnapshots,
  syncOrdersPickupCache,
  upsertPickupSnapshot,
  removePickupSnapshot,
  clearUserPickupCache,
  clearAllPickupCache,
} from '../services/offline-pickup-cache';
