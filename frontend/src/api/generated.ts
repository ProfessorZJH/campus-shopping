/* AUTO-GENERATED FROM docs/api/openapi.json — DO NOT EDIT BY HAND. */
/* Run: python scripts/generate-ts-api.py */

export interface ApiEnvelope<T> {
  code: string;
  info: string;
  data: T | null;
  traceId?: string | null;
  details?: Record<string, unknown> | null;
}

export interface AdmissionResponseDTO {
  applicationId: string;
  merchantName: string;
  category: string | null;
  contactName: string | null;
  contactPhone: string | null;
  storeName: string | null;
  location: string | null;
  status: 'SUBMITTED' | 'APPROVED' | 'REJECTED';
  rejectionReason: string | null;
  merchantId: string | null;
}

export interface AfterSaleResponseDTO {
  id: string;
  orderId: string;
  merchantId: string;
  status: 'REQUESTED' | 'REJECTED' | 'DISPUTED' | 'APPROVED';
  reason: string;
  decisionReason: string;
  createdAt: string;
  evidenceImageUrl: string;
}

export interface AiTurnDiagnosticsResponseDTO {
  answerSource: string;
  fallbackReason: string | null;
  genUiParseStatus: string;
  droppedBlockCount: number;
  providerHost: string | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  upstreamHttpStatus: number | null;
  llmCalls: number;
  primaryLlmCalls: number | null;
  auxLlmCalls: number | null;
  upstreamHttpRequests: number | null;
  retryCount: number | null;
  succeededCalls: number | null;
  failedCalls: number | null;
  usageMissingCalls: number | null;
  usageStatus: string | null;
  usageSource: string | null;
  mode: string | null;
  warning: string | null;
  vectorDegraded: boolean | null;
  vectorDegradeReason: string | null;
}

export interface AuditLogPageResponseDTO {
  items: AuditLogResponseDTO[];
  size: number;
  hasNext: boolean;
  nextCursor: string | null;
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

export interface CartAddRequestDTO {
  skuId: string;
  quantity: number;
}

export interface CartResponseDTO {
  merchantId: string;
  merchantName: string;
  skuId: string;
  title: string;
  specKey: string;
  imageUrl: string;
  priceCent: number;
  quoteVersion: number;
  quantity: number;
  available: number;
  sellable: boolean;
}

export interface CartSetRequestDTO {
  skuId: string;
  quantity: number;
}

export interface CategoryRequestDTO {
  code: string;
  name: string;
  active: boolean;
}

export interface CategoryResponseDTO {
  code: string;
  name: string;
  active: boolean;
}

export interface ChatRequestDTO {
  conversationId?: string | null;
  question: string;
  uiState?: UiStateDTO | null;
}

export interface ChatResponseDTO {
  conversationId: string;
  answer: string;
  mode: 'LOCAL_RETRIEVAL_DEMO' | 'LLM' | 'LOCAL_FALLBACK' | 'AGENT_V5';
  retrievalMode: 'REMOTE_EMBEDDING' | 'LOCAL_CHAR_NGRAM_DEMO' | 'BM25_DEGRADED' | 'AGENT_V5_TOOL_LOOP';
  warning: string | null;
  citations: CitationResponseDTO[];
  proposal: ProposalResponseDTO | null;
  latencyMs: number;
  budgetMaxCent: number | null;
  blocks: MessageBlockResponseDTO[] | null;
  diagnostics: AiTurnDiagnosticsResponseDTO | null;
}

export interface CheckoutItemDTO {
  skuId: string;
  quantity: number;
  expectedPriceCent: number;
  expectedVersion: number;
}

export interface CheckoutRequestDTO {
  merchantId: string;
  items: CheckoutItemDTO[];
  buyerRemark?: string | null;
  pickupSlot?: string | null;
}

export interface CitationResponseDTO {
  documentId: string;
  title: string;
  snippet: string;
}

export interface ConfirmProposalRequestDTO {
  selectedSkuIds: string[];
  itemQuantities?: Record<string, number> | null;
}

export interface ConversationResponseDTO {
  id: string;
  title: string;
  createdAt: string;
  lastActiveAt: string;
  summary: string;
}

export interface ConversationTurnStatusResponseDTO {
  conversationId: string;
  status: 'IDLE' | 'RUNNING' | 'CANCEL_REQUESTED';
  cancelRequestedAt: string | null;
}

export interface CsrfTokenResponseDTO {
  headerName: string;
  token: string;
}

export interface CurrentUserResponseDTO {
  userId: string;
  username: string;
  displayName: string;
  status: 'ACTIVE' | 'DISABLED';
}

export interface DiscoveryHomeResponseDTO {
  hotKeywords: string[];
  hotProducts: ProductResponseDTO[];
  recommendedProducts: ProductResponseDTO[];
  recentProducts: ProductResponseDTO[];
  favoriteProductIds: string[];
  recommendationReasons: Record<string, RecommendationReasonDTO>;
}

export interface DocumentUploadRequestDTO {
  rootId?: string | null;
  title: string;
  filename: string;
  contentType?: string | null;
  base64: string;
}

export interface ErrorResponse {
  code: FailureCode;
  info: string;
  data: null;
  traceId: string | null;
  details?: {
    fields?: {
      field: string;
      reason: string;
    }[];
    retryAfterSeconds?: number;
    allowMethods?: string[];
  } | null;
}

export type FailureCode = '0001' | '0002' | '0003' | 'A0001' | 'A0002' | 'A0003' | 'A0004' | 'A0005' | 'A0006' | 'A0007' | 'G0001' | 'G0002' | 'G0003' | 'G0004' | 'G0005' | 'G0006' | 'G0007' | 'M0001' | 'M0002' | 'M0003' | 'M0004' | 'M0005' | 'M0006' | 'C0001' | 'C0002' | 'C0003' | 'I0001' | 'I0002' | 'T0001' | 'T0002' | 'T0003' | 'T0004' | 'T0005' | 'T0006' | 'F0001' | 'F0002' | 'F0003' | 'AI0001' | 'AI0002' | 'AI0003' | 'AI0004' | 'AI0005' | 'AI0006' | 'AI0007';

export interface FavoriteStatusResponseDTO {
  productId: string;
  favorited: boolean;
}

export interface FileUploadRequestDTO {
  filename?: string;
  contentType?: string;
  base64: string;
}

export interface GovernanceRiskAlertResponseDTO {
  code: string;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  title: string;
  count: number;
  detail: string;
  targetRoute: string;
}

export interface ImageResponseDTO {
  url: string;
  imageId: string;
  provider: string;
  sortOrder: number;
}

export interface ImageSearchRequestDTO {
  filename?: string | null;
  contentType?: string | null;
  base64: string;
  hint?: string | null;
  merchantId?: string | null;
  limit?: number | null;
}

export interface ImageSearchResponseDTO {
  mode: 'VISION_LLM' | 'LOCAL_FALLBACK';
  recognizedName: string;
  recognizedCategory: string;
  keywords: string[];
  summary: string;
  warning: string;
  products: ProductResponseDTO[];
}

export interface InvitationRequestDTO {
  username: string;
}

export interface InvitationResponseDTO {
  id: string;
  merchantId: string;
  targetUserId: string;
  status: 'PENDING' | 'ACCEPTED' | 'CANCELED';
  expiresAt: string;
}

export interface KnowledgeBaseRequestDTO {
  merchantId?: string | null;
  name: string;
  visibility: 'PUBLIC' | 'MERCHANT_INTERNAL' | 'PLATFORM_INTERNAL';
}

export interface KnowledgeBaseResponseDTO {
  id: string;
  name: string;
  merchantId: string | null;
  visibility: 'PUBLIC' | 'MERCHANT_INTERNAL' | 'PLATFORM_INTERNAL';
}

export interface KnowledgeDebugHitResponseDTO {
  documentId: string;
  title: string;
  rootId: string;
  version: number;
  snippet: string;
  rank: number;
  score: number;
  scoreType: string;
}

export interface KnowledgeDebugRequestDTO {
  question: string;
  answerPreview?: boolean | null;
}

export interface KnowledgeDebugResponseDTO {
  query: string;
  retrievalMode: string;
  answerMode: string;
  answerPreview: string | null;
  warning: string | null;
  hits: KnowledgeDebugHitResponseDTO[];
  latencyMs: number;
}

export interface KnowledgeDocumentResponseDTO {
  id: string;
  rootId: string;
  baseId: string;
  title: string;
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'WITHDRAWN';
  indexStatus: 'PENDING' | 'READY' | 'FAILED';
  error: string | null;
  content: string | null;
  createdAt: string;
}

export interface LoginRequestDTO {
  username: string;
  password: string;
}

export interface MembershipResponseDTO {
  merchantId: string;
  userId: string;
  role: string;
  status: 'ACTIVE' | 'REVOKED';
}

export interface MerchantInsightsResponseDTO {
  merchantId: string;
  merchantName: string;
  windowDays: number;
  generatedAt: string;
  healthStatus: 'HEALTHY' | 'WATCH' | 'ACTION_REQUIRED';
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
  truncated: boolean;
}

export interface MerchantProfileRequestDTO {
  name: string;
  storeName: string;
  location: string;
  description?: string | null;
  businessHours?: string | null;
  imageUrl?: string | null;
}

export interface MerchantResponseDTO {
  merchantId: string;
  name: string;
  category: string;
  status: 'ACTIVE' | 'SUSPENDED';
  storeId: string;
  storeName: string;
  location: string;
  description: string;
  businessHours: string;
  imageUrl: string;
}

export interface MessageBlockResponseDTO {
  id: string;
  kind: 'markdown' | 'ui';
  text: string | null;
  component: string | null;
  status: string;
  props: Record<string, unknown> | null;
}

export interface MessageResponseDTO {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  citations: CitationResponseDTO[];
  citationStatus: 'AVAILABLE' | 'NONE' | 'MISSING' | 'HIDDEN';
  blocks: MessageBlockResponseDTO[] | null;
  diagnostics: AiTurnDiagnosticsResponseDTO | null;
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
  customCounters: Record<string, unknown>;
}

export interface OperationsStatisticsResponseDTO {
  periodStart: string;
  periodEnd: string;
  timezone: string;
  asOf: string;
  totalOrders: number;
  paidOrders: number;
  refundedOrders: number;
  completedAmountCent: number;
  refundRate: number | null;
  trend: StatisticsTrendDTO[];
  statuses: StatisticsStatusDTO[];
  products: StatisticsProductDTO[];
  metricNote: string;
}

export interface OrderEventResponseDTO {
  eventId: string;
  type: string;
  occurredAt: string;
  actorRole: string;
  reason: string;
}

export interface OrderItemResponseDTO {
  skuId: string;
  title: string;
  specKey: string;
  imageUrl: string;
  unitPriceCent: number;
  quantity: number;
}

export interface OrderResponseDTO {
  orderId: string;
  buyerId: string;
  merchantId: string;
  merchantName: string;
  storeId: string;
  pickupStoreName: string;
  pickupLocation: string;
  buyerRemark: string;
  pickupSlot: string;
  paymentChannel: string;
  paymentTradeNo: string;
  reviewed: boolean;
  status: 'PENDING_PAYMENT' | 'PAID' | 'COMPLETED' | 'CANCELED' | 'REFUNDED';
  totalCent: number;
  deadline: string;
  createdAt: string;
  items: OrderItemResponseDTO[];
  events: OrderEventResponseDTO[];
  pickup: PickupResponseDTO | null;
  afterSale: AfterSaleResponseDTO | null;
}

export interface OrderReviewRequestDTO {
  rating: number;
  tags?: string | null;
  content: string;
}

export interface PageResponseDTO {
  items: Record<string, unknown>[];
  page: number;
  size: number;
  total: number;
  hasNext: boolean;
}

export interface PermissionResponseDTO {
  code: string;
  label: string;
  grantable: boolean;
}

export interface PickupResponseDTO {
  status: 'WAIT_PREP' | 'PREPARING' | 'READY' | 'COMPLETED' | 'CANCELED';
  expiresAt: string | null;
  pickupCode: string;
}

export interface PlatformGovernanceOverviewResponseDTO {
  windowDays: number;
  generatedAt: string;
  healthLevel: 'HEALTHY' | 'ATTENTION' | 'CRITICAL';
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

export interface PriceRequestDTO {
  priceCent: number;
  expectedVersion: number;
}

export interface ProductAttributesDTO {
  flavor?: string | null;
  sugarLevel?: string | null;
  caffeine?: string | null;
  dietaryTags?: string[] | null;
  scenarios?: string[] | null;
  traits?: string[] | null;
  tags?: string[] | null;
  brand?: string | null;
}

export interface ProductImageUploadDTO {
  url: string;
}

export interface ProductRecommendationsResponseDTO {
  boughtTogether: ProductResponseDTO[];
  sameStoreHot: ProductResponseDTO[];
  recommendationReasons: Record<string, RecommendationReasonDTO>;
}

export interface ProductRequestDTO {
  title: string;
  description?: string | null;
  categoryCode: string;
  imageUrl?: string | null;
  imageUrls?: string[] | null;
  skus?: SkuRequestDTO[];
  attributes?: ProductAttributesDTO | null;
  expectedVersion?: number;
}

export interface ProductResponseDTO {
  productId: string;
  merchantId: string;
  merchantName: string;
  merchantStoreName: string;
  merchantLocation: string;
  storeId: string;
  title: string;
  description: string;
  categoryCode: string;
  imageUrl: string;
  images: ImageResponseDTO[];
  status: 'DRAFT' | 'PUBLISHED' | 'UNPUBLISHED';
  version: number;
  attributes: ProductAttributesDTO;
  skus: SkuResponseDTO[];
}

export interface ProductReviewResponseDTO {
  id: string;
  productId: string;
  buyerDisplayName: string;
  rating: number;
  tags: string;
  content: string;
  createdAt: string;
}

export interface ProductReviewSummaryResponseDTO {
  productId: string;
  averageRating: number;
  totalCount: number;
  items: ProductReviewResponseDTO[];
}

export interface ProposalItemResponseDTO {
  skuId: string;
  productId: string | null;
  merchantId: string;
  title: string;
  specKey: string;
  imageUrl: string;
  priceCent: number;
  quoteVersion: number;
  quantity: number;
  detailAvailable: boolean;
  detailUnavailableReason: string | null;
  reason: string;
  available: number | null;
}

export interface ProposalResponseDTO {
  id: string;
  status: 'PENDING' | 'CONFIRMED' | 'REJECTED' | 'EXPIRED';
  items: ProposalItemResponseDTO[];
  expiresAt: string;
}

export interface PublishRequestDTO {
  published: boolean;
}

export interface RecommendationReasonDTO {
  code: string;
  label: string;
  detail: string;
}

export interface RedisTelemetryResponseDTO {
  redisEnabled: boolean;
  securityConnected: boolean;
  cacheConnected: boolean;
  namespace: string;
  crawlerBlockedCount: number;
  rateLimitedCount: number;
  orderBrushBlockedCount: number;
  pinLockoutCount: number;
  displayCacheFailures: number;
  topHotKeywords: string[];
  topSellingProductIds: string[];
  activeRealtimeSubscribers: number;
  delayedExpiryQueueSize: number;
}

export interface RefundRequestDTO {
  reason: string;
  evidenceImageUrl?: string | null;
}

export interface RegisterRequestDTO {
  username: string;
  password: string;
  displayName: string;
}

export interface RegisterResponseDTO {
  userId: string;
}

export interface RenameConversationRequestDTO {
  title: string;
}

export interface ReplenishRequestDTO {
  quantity: number;
}

export type ResponseCode = '0000' | '0001' | '0002' | '0003' | 'A0001' | 'A0002' | 'A0003' | 'A0004' | 'A0005' | 'A0006' | 'A0007' | 'G0001' | 'G0002' | 'G0003' | 'G0004' | 'G0005' | 'G0006' | 'G0007' | 'M0001' | 'M0002' | 'M0003' | 'M0004' | 'M0005' | 'M0006' | 'C0001' | 'C0002' | 'C0003' | 'I0001' | 'I0002' | 'T0001' | 'T0002' | 'T0003' | 'T0004' | 'T0005' | 'T0006' | 'F0001' | 'F0002' | 'F0003' | 'AI0001' | 'AI0002' | 'AI0003' | 'AI0004' | 'AI0005' | 'AI0006' | 'AI0007';

export interface RestockAlertResponseDTO {
  skuId: string;
  productId: string;
  productTitle: string;
  specKey: string;
  available: number;
  recentSoldQuantity: number;
  estimatedDaysOfCover: number | null;
  suggestedRestockQuantity: number;
  urgency: 'CRITICAL' | 'LOW' | 'WATCH';
}

export interface ReviewRequestDTO {
  approved: boolean;
  reason?: string | null;
}

export interface RoleAssignmentRequestDTO {
  roleCode: string;
}

export interface RoleRequestDTO {
  name: string;
  permissions: ('aftersale.read' | 'aftersale.review' | 'dashboard.read' | 'knowledge.manage' | 'knowledge.read' | 'order.prepare' | 'order.read' | 'pickup.verify' | 'product.read' | 'product.write' | 'stock.read' | 'stock.replenish')[];
}

export interface RoleResponseDTO {
  code: string;
  name: string;
  permissions: string[];
  builtin: boolean;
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

export interface SkuRequestDTO {
  specKey: string;
  priceCent: number;
  specAttributes?: Record<string, unknown> | null;
}

export interface SkuResponseDTO {
  skuId: string;
  specKey: string;
  priceCent: number;
  status: 'ACTIVE' | 'INACTIVE';
  quoteVersion: number;
  available: number;
  specAttributes: Record<string, unknown>;
}

export interface SkuStatusRequestDTO {
  active: boolean;
  expectedVersion: number;
}

export interface StateRequestDTO {
  active: boolean;
  reason: string;
}

export interface StatisticsProductDTO {
  productId?: string;
  title?: string;
  quantity?: number;
}

export interface StatisticsResponseDTO {
  totalOrders: number;
  pendingCount: number;
  paidCount: number;
  completedCount: number;
  refundedCount: number;
  completedAmountCent: number;
}

export interface StatisticsStatusDTO {
  status?: string;
  orderCount?: number;
  amountCent?: number;
}

export interface StatisticsTrendDTO {
  day?: string;
  orderCount?: number;
}

export interface StockMovementResponseDTO {
  id: string;
  skuId: string;
  type: 'REPLENISH' | 'RESERVE' | 'RELEASE' | 'CONSUME';
  quantity: number;
  bizKey: string;
  createdAt: string;
}

export interface StockResponseDTO {
  skuId: string;
  productId: string | null;
  productTitle: string | null;
  specKey: string | null;
  imageUrl: string | null;
  storeId: string;
  onHand: number;
  reserved: number;
  available: number;
  version: number;
}

export interface SubmitMerchantApplicationRequestDTO {
  merchantName: string;
  category: string;
  contactName: string;
  contactPhone: string;
  storeName: string;
  location: string;
}

export interface SubmitMerchantApplicationResponseDTO {
  applicationId: string;
  status: 'SUBMITTED' | 'APPROVED' | 'REJECTED';
}

export interface TokenResponseDTO {
  token: string;
  expiresAt: string;
  pickupCode: string;
  pinCode: string;
  qrPayload: string;
}

export interface UiStateDTO {
  selectedSkuIds?: string[];
  itemQuantities?: Record<string, unknown>;
  activeCanvasTab?: string;
  canvasVariables?: Record<string, unknown>;
}

export interface UserMemoryResponseDTO {
  dietaryExclusions: string[];
  tastePreferences: string[];
  defaultPickupZone: string;
  typicalBudgetMinCent: number | null;
  typicalBudgetMaxCent: number | null;
  dislikedTerms: string[];
  version: number;
  updatedAt: string | null;
}

export interface VerifyPickupRequestDTO {
  token: string;
}

export interface WorkspaceResponseDTO {
  platformAdmin: boolean;
  merchantPermissions: Record<string, string[]>;
  memberships: MembershipResponseDTO[];
  merchants: MerchantResponseDTO[];
}

export interface ApiEndpoints {
  '/api/v1/admin/aftersales': {
    GET: {
      request: never;
      response: AfterSaleResponseDTO[];
    };
  };
  '/api/v1/admin/aftersales/page': {
    GET: {
      request: never;
      response: {
        items: AfterSaleResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/admin/audit-logs': {
    GET: {
      request: never;
      response: AuditLogPageResponseDTO;
    };
  };
  '/api/v1/admin/categories': {
    POST: {
      request: CategoryRequestDTO;
      response: null;
    };
  };
  '/api/v1/admin/governance/overview': {
    GET: {
      request: never;
      response: PlatformGovernanceOverviewResponseDTO;
    };
  };
  '/api/v1/admin/merchant-applications': {
    GET: {
      request: never;
      response: AdmissionResponseDTO[];
    };
  };
  '/api/v1/admin/merchant-applications/page': {
    GET: {
      request: never;
      response: {
        items: AdmissionResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/admin/merchant-applications/{applicationId}/review': {
    POST: {
      request: ReviewRequestDTO & unknown;
      response: MerchantResponseDTO | null;
    };
  };
  '/api/v1/admin/merchants': {
    GET: {
      request: never;
      response: MerchantResponseDTO[];
    };
  };
  '/api/v1/admin/merchants/page': {
    GET: {
      request: never;
      response: {
        items: MerchantResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/admin/merchants/{merchantId}/state': {
    POST: {
      request: StateRequestDTO;
      response: null;
    };
  };
  '/api/v1/admin/observability/snapshot': {
    GET: {
      request: never;
      response: ObservabilitySnapshotResponseDTO;
    };
  };
  '/api/v1/admin/orders': {
    GET: {
      request: never;
      response: OrderResponseDTO[];
    };
  };
  '/api/v1/admin/orders/page': {
    GET: {
      request: never;
      response: {
        items: OrderResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/admin/orders/{orderId}/refund-decision': {
    POST: {
      request: ReviewRequestDTO & {
        reason: string;
      };
      response: null;
    };
  };
  '/api/v1/admin/products': {
    GET: {
      request: never;
      response: ProductResponseDTO[];
    };
  };
  '/api/v1/admin/products/page': {
    GET: {
      request: never;
      response: {
        items: ProductResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/admin/products/{productId}/unpublish': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/admin/redis-telemetry': {
    GET: {
      request: never;
      response: RedisTelemetryResponseDTO;
    };
  };
  '/api/v1/admin/statistics': {
    GET: {
      request: never;
      response: StatisticsResponseDTO;
    };
  };
  '/api/v1/admin/statistics/operations': {
    GET: {
      request: never;
      response: OperationsStatisticsResponseDTO;
    };
  };
  '/api/v1/ai/chat': {
    POST: {
      request: ChatRequestDTO;
      response: ChatResponseDTO;
    };
  };
  '/api/v1/ai/conversations': {
    GET: {
      request: never;
      response: ConversationResponseDTO[];
    };
  };
  '/api/v1/ai/conversations/{conversationId}': {
    PATCH: {
      request: RenameConversationRequestDTO;
      response: ConversationResponseDTO;
    };
  };
  '/api/v1/ai/conversations/{conversationId}/messages': {
    GET: {
      request: never;
      response: MessageResponseDTO[];
    };
  };
  '/api/v1/ai/conversations/{conversationId}/proposals': {
    GET: {
      request: never;
      response: ProposalResponseDTO[];
    };
  };
  '/api/v1/ai/conversations/{conversationId}/turn/cancel': {
    POST: {
      request: never;
      response: ConversationTurnStatusResponseDTO;
    };
  };
  '/api/v1/ai/conversations/{conversationId}/turn/status': {
    GET: {
      request: never;
      response: ConversationTurnStatusResponseDTO;
    };
  };
  '/api/v1/ai/debug/retrieval': {
    POST: {
      request: KnowledgeDebugRequestDTO;
      response: KnowledgeDebugResponseDTO;
    };
  };
  '/api/v1/ai/image-search': {
    POST: {
      request: ImageSearchRequestDTO;
      response: ImageSearchResponseDTO;
    };
  };
  '/api/v1/ai/memory': {
    GET: {
      request: never;
      response: UserMemoryResponseDTO;
    };
    DELETE: {
      request: never;
      response: UserMemoryResponseDTO;
    };
  };
  '/api/v1/ai/memory/items': {
    DELETE: {
      request: never;
      response: UserMemoryResponseDTO;
    };
  };
  '/api/v1/ai/proposals/{proposalId}/confirm': {
    POST: {
      request: ConfirmProposalRequestDTO;
      response: ProposalResponseDTO;
    };
  };
  '/api/v1/ai/proposals/{proposalId}/reject': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/auth/csrf': {
    GET: {
      request: never;
      response: CsrfTokenResponseDTO;
    };
  };
  '/api/v1/auth/login': {
    POST: {
      request: LoginRequestDTO;
      response: CurrentUserResponseDTO;
    };
  };
  '/api/v1/auth/logout': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/auth/me': {
    GET: {
      request: never;
      response: CurrentUserResponseDTO;
    };
  };
  '/api/v1/auth/register': {
    POST: {
      request: RegisterRequestDTO;
      response: RegisterResponseDTO;
    };
  };
  '/api/v1/cart': {
    GET: {
      request: never;
      response: CartResponseDTO[];
    };
    POST: {
      request: CartAddRequestDTO;
      response: null;
    };
    PUT: {
      request: CartSetRequestDTO;
      response: null;
    };
  };
  '/api/v1/cart/{skuId}': {
    DELETE: {
      request: never;
      response: null;
    };
  };
  '/api/v1/categories': {
    GET: {
      request: never;
      response: CategoryResponseDTO[];
    };
  };
  '/api/v1/discovery/home': {
    GET: {
      request: never;
      response: DiscoveryHomeResponseDTO;
    };
  };
  '/api/v1/favorites': {
    GET: {
      request: never;
      response: ProductResponseDTO[];
    };
  };
  '/api/v1/invitations': {
    GET: {
      request: never;
      response: InvitationResponseDTO[];
    };
  };
  '/api/v1/invitations/{id}/accept': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/knowledge/bases': {
    GET: {
      request: never;
      response: KnowledgeBaseResponseDTO[];
    };
    POST: {
      request: KnowledgeBaseRequestDTO & unknown;
      response: KnowledgeBaseResponseDTO;
    };
  };
  '/api/v1/knowledge/bases/{baseId}/documents': {
    GET: {
      request: never;
      response: KnowledgeDocumentResponseDTO[];
    };
    POST: {
      request: DocumentUploadRequestDTO;
      response: KnowledgeDocumentResponseDTO;
    };
  };
  '/api/v1/knowledge/bases/{baseId}/documents/page': {
    GET: {
      request: never;
      response: {
        items: KnowledgeDocumentResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/knowledge/documents/{documentId}': {
    GET: {
      request: never;
      response: KnowledgeDocumentResponseDTO;
    };
  };
  '/api/v1/knowledge/documents/{documentId}/index': {
    POST: {
      request: never;
      response: KnowledgeDocumentResponseDTO;
    };
  };
  '/api/v1/knowledge/documents/{documentId}/publish': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/knowledge/documents/{documentId}/withdraw': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/merchant-applications': {
    POST: {
      request: SubmitMerchantApplicationRequestDTO;
      response: SubmitMerchantApplicationResponseDTO;
    };
  };
  '/api/v1/merchant-applications/mine': {
    GET: {
      request: never;
      response: AdmissionResponseDTO[];
    };
  };
  '/api/v1/merchant-applications/mine/page': {
    GET: {
      request: never;
      response: {
        items: AdmissionResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/public': {
    GET: {
      request: never;
      response: MerchantResponseDTO[];
    };
  };
  '/api/v1/merchants/public/page': {
    GET: {
      request: never;
      response: {
        items: MerchantResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/public/{merchantId}': {
    GET: {
      request: never;
      response: MerchantResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/aftersales': {
    GET: {
      request: never;
      response: AfterSaleResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/aftersales/page': {
    GET: {
      request: never;
      response: {
        items: AfterSaleResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/{merchantId}/audit-logs': {
    GET: {
      request: never;
      response: AuditLogPageResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/images': {
    POST: {
      request: FileUploadRequestDTO;
      response: ProductImageUploadDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/insights': {
    GET: {
      request: never;
      response: MerchantInsightsResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/invitations': {
    POST: {
      request: InvitationRequestDTO;
      response: InvitationResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/members': {
    GET: {
      request: never;
      response: MembershipResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/members/{userId}': {
    DELETE: {
      request: never;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/orders': {
    GET: {
      request: never;
      response: OrderResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/orders/page': {
    GET: {
      request: never;
      response: {
        items: OrderResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/{merchantId}/orders/{orderId}/after-sale-history': {
    GET: {
      request: never;
      response: OrderEventResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/orders/{orderId}/prepare': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/orders/{orderId}/ready': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/orders/{orderId}/refund-decision': {
    POST: {
      request: ReviewRequestDTO & {
        reason: string;
      };
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/orders/{orderId}/verify': {
    POST: {
      request: VerifyPickupRequestDTO;
      response: OrderResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/pickups/quick-verify': {
    POST: {
      request: VerifyPickupRequestDTO;
      response: OrderResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/products': {
    GET: {
      request: never;
      response: ProductResponseDTO[];
    };
    POST: {
      request: ProductRequestDTO & unknown;
      response: ProductResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/products/page': {
    GET: {
      request: never;
      response: {
        items: ProductResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/{merchantId}/products/{productId}': {
    PUT: {
      request: ProductRequestDTO & unknown;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/products/{productId}/publish': {
    POST: {
      request: PublishRequestDTO;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/products/{productId}/skus': {
    POST: {
      request: SkuRequestDTO;
      response: ProductResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/price': {
    PUT: {
      request: PriceRequestDTO;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/status': {
    PUT: {
      request: SkuStatusRequestDTO;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/profile': {
    PUT: {
      request: MerchantProfileRequestDTO;
      response: MerchantResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/rbac/members/{userId}/role': {
    PUT: {
      request: RoleAssignmentRequestDTO;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/rbac/permissions': {
    GET: {
      request: never;
      response: PermissionResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/rbac/roles': {
    GET: {
      request: never;
      response: RoleResponseDTO[];
    };
    POST: {
      request: RoleRequestDTO;
      response: RoleResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/rbac/roles/{code}': {
    PUT: {
      request: RoleRequestDTO;
      response: RoleResponseDTO;
    };
    DELETE: {
      request: never;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/statistics': {
    GET: {
      request: never;
      response: StatisticsResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/statistics/operations': {
    GET: {
      request: never;
      response: OperationsStatisticsResponseDTO;
    };
  };
  '/api/v1/merchants/{merchantId}/stock-movements': {
    GET: {
      request: never;
      response: StockMovementResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/stock-movements/page': {
    GET: {
      request: never;
      response: {
        items: StockMovementResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/{merchantId}/stocks': {
    GET: {
      request: never;
      response: StockResponseDTO[];
    };
  };
  '/api/v1/merchants/{merchantId}/stocks/page': {
    GET: {
      request: never;
      response: {
        items: StockResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/merchants/{merchantId}/stocks/{skuId}/replenish': {
    POST: {
      request: ReplenishRequestDTO;
      response: null;
    };
  };
  '/api/v1/merchants/{merchantId}/store/images': {
    POST: {
      request: FileUploadRequestDTO;
      response: ProductImageUploadDTO;
    };
  };
  '/api/v1/orders': {
    GET: {
      request: never;
      response: OrderResponseDTO[];
    };
    POST: {
      request: CheckoutRequestDTO;
      response: OrderResponseDTO;
    };
  };
  '/api/v1/orders/page': {
    GET: {
      request: never;
      response: {
        items: OrderResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/orders/{orderId}': {
    GET: {
      request: never;
      response: OrderResponseDTO;
    };
  };
  '/api/v1/orders/{orderId}/appeal': {
    POST: {
      request: never;
      response: null;
    };
  };
  '/api/v1/orders/{orderId}/cancel': {
    POST: {
      request: never;
      response: OrderResponseDTO;
    };
  };
  '/api/v1/orders/{orderId}/pay': {
    POST: {
      request: never;
      response: OrderResponseDTO;
    };
  };
  '/api/v1/orders/{orderId}/pickup-token': {
    POST: {
      request: never;
      response: TokenResponseDTO;
    };
  };
  '/api/v1/orders/{orderId}/refunds': {
    POST: {
      request: RefundRequestDTO;
      response: AfterSaleResponseDTO;
    };
  };
  '/api/v1/orders/{orderId}/reviews': {
    POST: {
      request: OrderReviewRequestDTO;
      response: ProductReviewResponseDTO[];
    };
  };
  '/api/v1/products': {
    GET: {
      request: never;
      response: ProductResponseDTO[];
    };
  };
  '/api/v1/products/page': {
    GET: {
      request: never;
      response: {
        items: ProductResponseDTO[];
        page: number;
        size: number;
        total: number;
        hasNext: boolean;
      };
    };
  };
  '/api/v1/products/{productId}': {
    GET: {
      request: never;
      response: ProductResponseDTO;
    };
  };
  '/api/v1/products/{productId}/favorite': {
    GET: {
      request: never;
      response: FavoriteStatusResponseDTO;
    };
    POST: {
      request: never;
      response: FavoriteStatusResponseDTO;
    };
    DELETE: {
      request: never;
      response: null;
    };
  };
  '/api/v1/products/{productId}/recommendations': {
    GET: {
      request: never;
      response: ProductRecommendationsResponseDTO;
    };
  };
  '/api/v1/products/{productId}/reviews': {
    GET: {
      request: never;
      response: ProductReviewSummaryResponseDTO;
    };
  };
  '/api/v1/workspace': {
    GET: {
      request: never;
      response: WorkspaceResponseDTO;
    };
  };
}
