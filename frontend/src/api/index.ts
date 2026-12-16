/**
 * API 契约与传输层统一出口（Phase 4B 目录收敛）。
 * 所有类型均由 scripts/generate-ts-api.py 从 docs/api/openapi.json 自动生成。
 */
export type * from './generated';
export type {
  ApiEnvelope,
  ChatMode,
  ChatResponse,
  Citation,
  CitationStatus,
  MessageResponse,
  PageResponse,
  Proposal,
  ProposalItem,
  ProposalPreviewEvent,
  RetrievalMode,
} from '../services/api-types';
export { createTypedApiClient, resolveTypedApiPath, typedApi } from './typed-client';
export type {
  ApiPath,
  ApiRequestOf,
  ApiResponseOf,
  HttpMethodFor,
  PathParamsOf,
  TypedRequestOptions,
} from './typed-client';
export {
  api,
  query,
  stream,
  resetCsrf,
  warmCsrf,
  onUnauthorized,
  setIdentityGuard,
} from '../services/api.js';
