/**
 * 传输层类型定义，字段与后端 HTTP / SSE 契约保持一致。
 * 这里只描述 HTTP 与流式事件响应结构，不复制领域状态机或权限规则。
 */
import type { MessageBlockResponseDTO } from '../api/generated';

export type { ApiEndpoints, MessageBlockResponseDTO } from '../api/generated';
export type * as GeneratedApi from '../api/generated';

export interface ApiEnvelope<T> {
  code: string;
  info: string;
  data: T | null;
  traceId?: string | null;
  details?: Record<string, unknown> | null;
}

export interface PageResponse<T> {
  items: T[];
  page: number;
  size: number;
  total: number;
  hasNext: boolean;
}

export type ChatMode = 'LOCAL_RETRIEVAL_DEMO' | 'LLM' | 'LOCAL_FALLBACK';
export type RetrievalMode = 'REMOTE_EMBEDDING' | 'LOCAL_CHAR_NGRAM_DEMO' | 'BM25_DEGRADED';

export interface Citation {
  documentId: string;
  title: string;
  snippet: string;
}

export type CitationStatus = 'AVAILABLE' | 'NONE' | 'MISSING' | 'HIDDEN';

export interface MessageResponse {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  citations: Citation[];
  citationStatus: CitationStatus;
  blocks?: MessageBlockResponseDTO[] | null;
}

export interface ProposalItem {
  skuId: string;
  productId?: string | null;
  merchantId: string;
  merchantName?: string;
  categoryCode?: string;
  categoryName?: string;
  badge?: string;
  stockText?: string;
  title: string;
  specKey: string;
  imageUrl: string;
  priceCent: number;
  quoteVersion: number;
  quantity: number;
  available?: number | null;
  detailAvailable?: boolean;
  detailUnavailableReason?: string | null;
  reason?: string;
}

export interface Proposal {
  id: string;
  status: 'PENDING' | 'CONFIRMED' | 'REJECTED' | 'EXPIRED';
  items: ProposalItem[];
  expiresAt: string;
}

export interface ChatResponse {
  conversationId: string;
  answer: string;
  mode: ChatMode;
  retrievalMode: RetrievalMode;
  warning: string | null;
  citations: Citation[];
  proposal: Proposal | null;
  latencyMs: number;
  budgetMaxCent?: number | null;
  blocks?: MessageBlockResponseDTO[] | null;
}

export interface ProposalPreviewEvent {
  conversationId?: string | null;
  proposalId?: string | null;
  items: ProposalItem[];
  citations: Citation[];
  expiresAt?: string | null;
}

export interface AuditLogResponseDTO {
  id: string;
  actorUserId: string;
  action: string;
  targetId: string;
  merchantId: string | null;
  detail: string;
  createdAt: string;
}

export interface AuditLogPageResponseDTO {
  items: AuditLogResponseDTO[];
  size: number;
  hasNext: boolean;
  nextCursor: string | null;
}

export interface RouteMetricResponseDTO {
  method: string;
  route: string;
  count: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  maxLatencyMs: number;
}

export interface ObservabilitySnapshotResponseDTO {
  generatedAt: string;
  uptimeSeconds: number;
  inFlightRequests: number;
  totalRequests: number;
  status2xxCount: number;
  status4xxCount: number;
  status5xxCount: number;
  errorRate: number;
  heapUsedBytes: number;
  heapMaxBytes: number;
  nonHeapUsedBytes: number;
  liveThreads: number;
  peakThreads: number;
  gcCount: number;
  gcTimeMs: number;
  routes: RouteMetricResponseDTO[];
  customCounters: Record<string, number>;
}

export type RestockUrgency = 'CRITICAL' | 'LOW' | 'WATCH';

export interface RestockAlertResponseDTO {
  skuId: string;
  productId: string;
  productTitle: string;
  specKey: string;
  available: number;
  recentSoldQuantity: number;
  estimatedDaysOfCover: number | null;
  suggestedRestockQuantity: number;
  urgency: RestockUrgency;
}

export type MerchantHealthStatus = 'HEALTHY' | 'WATCH' | 'ACTION_REQUIRED';

export interface MerchantInsightsResponseDTO {
  merchantId: string;
  merchantName: string;
  windowDays: number;
  generatedAt: string;
  healthStatus: MerchantHealthStatus;
  totalOrders: number;
  paidOrders: number;
  completedOrders: number;
  refundedOrders: number;
  refundRate: number | null;
  completedAmountCent: number;
  pendingPickupCount: number;
  readyPickupCount: number;
  openAfterSaleCount: number;
  activeSkuCount: number;
  zeroStockSkuCount: number;
  lowStockSkuCount: number;
  restockAlerts: RestockAlertResponseDTO[];
  actionHints: string[];
}

export interface GovernanceRiskAlertResponseDTO {
  code: string;
  severity: 'HIGH' | 'MEDIUM' | 'LOW' | string;
  title: string;
  count: number;
  detail: string;
  targetRoute: string;
}

export interface PlatformGovernanceOverviewResponseDTO {
  windowDays: number;
  generatedAt: string;
  healthLevel: 'HEALTHY' | 'ATTENTION' | 'CRITICAL' | string;
  totalMerchants: number;
  activeMerchants: number;
  suspendedMerchants: number;
  pendingApplications: number;
  totalProducts: number;
  publishedProducts: number;
  openAfterSales: number;
  platformReviewAfterSales: number;
  failedKnowledgeDocs: number;
  indexingKnowledgeDocs: number;
  riskAlerts: GovernanceRiskAlertResponseDTO[];
  actionHints: string[];
}
