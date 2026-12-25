"""逐字段核对的响应约束。所有字段必须出现；只有明确列出的字段允许 null。"""
from copy import deepcopy
import re

# 格式为 (非空字段, 可空字段)；新增/删除 DTO 字段必须人工决定语义。
FIELDS = {
    'AdmissionResponseDTO': ('applicationId merchantName status', 'category contactName contactPhone storeName location rejectionReason merchantId'),
    'AiTurnDiagnosticsResponseDTO': ('answerSource genUiParseStatus droppedBlockCount llmCalls', 'fallbackReason providerHost model promptTokens completionTokens reasoningTokens totalTokens upstreamHttpStatus primaryLlmCalls auxLlmCalls upstreamHttpRequests retryCount succeededCalls failedCalls usageMissingCalls usageStatus usageSource mode warning vectorDegraded vectorDegradeReason'),
    'AfterSaleResponseDTO': ('id orderId merchantId status reason decisionReason createdAt evidenceImageUrl', ''),
    'AuditLogPageResponseDTO': ('items size hasNext', 'nextCursor'),
    'AuditLogResponseDTO': ('id actorUserId action targetId detail createdAt', 'merchantId'),
    'CartResponseDTO': ('merchantId merchantName skuId title specKey imageUrl priceCent quoteVersion quantity available sellable', ''),
    'CategoryResponseDTO': ('code name active', ''),
    'ChatResponseDTO': ('conversationId answer mode retrievalMode citations latencyMs', 'warning proposal budgetMaxCent blocks diagnostics'),
    'CitationResponseDTO': ('documentId title snippet', ''),
    'ConversationResponseDTO': ('id title createdAt lastActiveAt summary', ''),
    'ConversationTurnStatusResponseDTO': ('conversationId status', 'cancelRequestedAt'),
    'CsrfTokenResponseDTO': ('headerName token', ''),
    'CurrentUserResponseDTO': ('userId username displayName status', ''),
    'DiscoveryHomeResponseDTO': ('hotKeywords hotProducts recommendedProducts recentProducts favoriteProductIds recommendationReasons', ''),
    'FavoriteStatusResponseDTO': ('productId favorited', ''),
    'GovernanceRiskAlertResponseDTO': ('code severity title count detail targetRoute', ''),
    'ImageResponseDTO': ('url imageId provider sortOrder', ''),
    'ImageSearchResponseDTO': ('mode recognizedName recognizedCategory keywords summary warning products', ''),
    'InvitationResponseDTO': ('id merchantId targetUserId status expiresAt', ''),
    'KnowledgeBaseResponseDTO': ('id name visibility', 'merchantId'),
    'KnowledgeDocumentResponseDTO': ('id rootId baseId title version status indexStatus createdAt', 'error content'),
    'KnowledgeDebugHitResponseDTO': ('documentId title rootId version snippet rank score scoreType', ''),
    'KnowledgeDebugResponseDTO': ('query retrievalMode answerMode hits latencyMs', 'answerPreview warning'),
    'MembershipResponseDTO': ('merchantId userId role status', ''),
    'MerchantInsightsResponseDTO': ('merchantId merchantName windowDays generatedAt healthStatus totalOrders paidOrders completedOrders refundedOrders completedAmountCent pendingPickupCount readyPickupCount openAfterSaleCount activeSkuCount zeroStockSkuCount lowStockSkuCount truncated restockAlerts actionHints', 'refundRate'),
    'MerchantResponseDTO': ('merchantId name category status storeId storeName location description businessHours imageUrl', ''),
    'MessageBlockResponseDTO': ('id kind status', 'text component props'),
    'MessageResponseDTO': ('id role content createdAt citations citationStatus', 'blocks diagnostics'),
    'OrderEventResponseDTO': ('eventId type occurredAt actorRole reason', ''),
    'OrderItemResponseDTO': ('skuId title specKey imageUrl unitPriceCent quantity', ''),
    'OrderResponseDTO': ('orderId buyerId merchantId merchantName storeId pickupStoreName pickupLocation buyerRemark pickupSlot paymentChannel paymentTradeNo reviewed status totalCent deadline createdAt items events', 'pickup afterSale'),
    'ObservabilitySnapshotResponseDTO': ('generatedAt uptimeSeconds inFlightRequests totalRequests status2xxCount status4xxCount status5xxCount errorRate heapUsedBytes heapMaxBytes nonHeapUsedBytes liveThreads peakThreads gcCount gcTimeMs routes customCounters', ''),
    'OperationsStatisticsResponseDTO': ('periodStart periodEnd timezone asOf totalOrders paidOrders refundedOrders completedAmountCent trend statuses products metricNote', 'refundRate'),
    'PageResponseDTO': ('items page size total hasNext', ''),
    'PermissionResponseDTO': ('code label grantable', ''),
    'PickupResponseDTO': ('status pickupCode', 'expiresAt'),
    'PlatformGovernanceOverviewResponseDTO': ('windowDays generatedAt healthLevel totalMerchants activeMerchants suspendedMerchants pendingApplications totalProducts publishedProducts openAfterSales platformReviewAfterSales failedKnowledgeDocs indexingKnowledgeDocs riskAlerts actionHints', ''),
    'ProductImageUploadDTO': ('url', ''),
    'ProductRecommendationsResponseDTO': ('boughtTogether sameStoreHot recommendationReasons', ''),
    'ProductResponseDTO': ('productId merchantId merchantName merchantStoreName merchantLocation storeId title description categoryCode imageUrl status version skus images attributes', ''),
    'ProductReviewResponseDTO': ('id productId buyerDisplayName rating tags content createdAt', ''),
    'ProductReviewSummaryResponseDTO': ('productId averageRating totalCount items', ''),
    'ProposalItemResponseDTO': ('skuId merchantId title specKey imageUrl priceCent quoteVersion quantity detailAvailable reason', 'productId detailUnavailableReason available'),
    'ProposalResponseDTO': ('id status items expiresAt', ''),
    'RedisTelemetryResponseDTO': ('redisEnabled securityConnected cacheConnected namespace crawlerBlockedCount rateLimitedCount orderBrushBlockedCount pinLockoutCount displayCacheFailures topHotKeywords topSellingProductIds activeRealtimeSubscribers delayedExpiryQueueSize', ''),
    'RegisterResponseDTO': ('userId', ''),
    'RestockAlertResponseDTO': ('skuId productId productTitle specKey available recentSoldQuantity suggestedRestockQuantity urgency', 'estimatedDaysOfCover'),
    'RoleResponseDTO': ('code name permissions builtin', ''),
    'RouteMetricResponseDTO': ('method route count status2xx status4xx status5xx avgLatencyMs p50LatencyMs p95LatencyMs p99LatencyMs maxLatencyMs', ''),
    'SkuResponseDTO': ('skuId specKey priceCent status quoteVersion available specAttributes', ''),
    'StatisticsResponseDTO': ('totalOrders pendingCount paidCount completedCount refundedCount completedAmountCent', ''),
    'StockMovementResponseDTO': ('id skuId type quantity bizKey createdAt', ''),
    'StockResponseDTO': ('skuId storeId onHand reserved available version', 'productId productTitle specKey imageUrl'),
    'SubmitMerchantApplicationResponseDTO': ('applicationId status', ''),
    'TokenResponseDTO': ('token expiresAt pickupCode pinCode qrPayload', ''),
    'UserMemoryResponseDTO': ('dietaryExclusions tastePreferences defaultPickupZone dislikedTerms version', 'typicalBudgetMinCent typicalBudgetMaxCent updatedAt'),
    'WorkspaceResponseDTO': ('platformAdmin merchantPermissions memberships merchants', ''),
}

ENUM_FIELDS = {
    ('AdmissionResponseDTO', 'status'): 'merchant/model/valobj/MerchantApplicationStatusEnumVO',
    ('SubmitMerchantApplicationResponseDTO', 'status'): 'merchant/model/valobj/MerchantApplicationStatusEnumVO',
    ('CurrentUserResponseDTO', 'status'): 'identity/model/valobj/UserAccountStatusEnumVO',
    ('OrderResponseDTO', 'status'): 'trading/model/valobj/OrderStatusEnumVO',
    ('AfterSaleResponseDTO', 'status'): 'trading/model/valobj/AfterSaleStatusEnumVO',
    ('ProductResponseDTO', 'status'): 'catalog/model/valobj/ProductStatusEnumVO',
    ('SkuResponseDTO', 'status'): 'catalog/model/valobj/SkuStatusEnumVO',
    ('PickupResponseDTO', 'status'): 'fulfillment/model/valobj/PickupStatusEnumVO',
    ('ConversationTurnStatusResponseDTO', 'status'): 'shoppingai/model/valobj/ConversationTurnStatusEnumVO',
    ('KnowledgeBaseResponseDTO', 'visibility'): 'shoppingai/model/valobj/KnowledgeVisibilityEnumVO',
    ('KnowledgeDocumentResponseDTO', 'status'): 'shoppingai/model/valobj/KnowledgeDocumentStatusEnumVO',
    ('KnowledgeDocumentResponseDTO', 'indexStatus'): 'shoppingai/model/valobj/KnowledgeIndexStatusEnumVO',
    ('MerchantResponseDTO', 'status'): 'merchant/model/valobj/MerchantStatusEnumVO',
    ('MembershipResponseDTO', 'status'): 'identity/model/valobj/MembershipStatusEnumVO',
    ('InvitationResponseDTO', 'status'): 'identity/model/valobj/InvitationStatusEnumVO',
    ('StockMovementResponseDTO', 'type'): 'inventory/model/valobj/StockMovementTypeEnumVO',
}


def enum_codes(root, source):
    path = root/'campus-shopping-domain/src/main/java/cn/bugstack/ai/domain'/f'{source}.java'
    # 状态 HTTP 编码与枚举名一致；兼容带描述参数和无参数的状态枚举。
    values = re.findall(r'^\s*([A-Z][A-Z_0-9]*)\s*(?:\(|[,;}])', path.read_text('utf-8'), re.M)
    assert values, path
    return values


def merge_response_rules(schemas, root):
    response_names = {n for n in schemas if n.endswith('ResponseDTO')} | {'ProductImageUploadDTO'}
    assert response_names == set(FIELDS), '响应 DTO 约束表缺项/遗留'
    for name, (non_null, nullable) in FIELDS.items():
        properties = schemas[name]['properties']
        assert set(properties) == set((non_null+' '+nullable).split()), name+' 响应字段漂移'
        schemas[name]['required'] = list(properties)
        schemas[name]['x-nullable-fields'] = nullable.split()
        for field in nullable.split():
            properties[field] = {'anyOf': [properties[field], {'type': 'null'}]}
    for (name, field), source in ENUM_FIELDS.items():
        schemas[name]['properties'][field]['enum'] = enum_codes(root, source)
    schemas['MessageResponseDTO']['properties']['role']['enum'] = ['user', 'assistant']
    schemas['MessageResponseDTO']['properties']['citationStatus']['enum'] = ['AVAILABLE', 'NONE', 'MISSING', 'HIDDEN']
    schemas['MessageBlockResponseDTO']['properties']['kind']['enum'] = ['markdown', 'ui']
    schemas['ChatResponseDTO']['properties']['mode']['enum'] = ['LOCAL_RETRIEVAL_DEMO', 'LLM', 'LOCAL_FALLBACK', 'AGENT_V5']
    schemas['ChatResponseDTO']['properties']['retrievalMode']['enum'] = ['REMOTE_EMBEDDING', 'LOCAL_CHAR_NGRAM_DEMO', 'BM25_DEGRADED', 'AGENT_V5_TOOL_LOOP']
    schemas['OrderResponseDTO']['properties']['items']['minItems'] = 1
    schemas['ProductResponseDTO']['properties']['skus'].update(minItems=1, maxItems=20)
    schemas['ProposalResponseDTO']['properties']['status']['enum'] = [
        *enum_codes(root, 'shoppingai/model/valobj/ProposalStatusEnumVO'),
        'EXPIRED',
    ]
    schemas['ProposalResponseDTO']['properties']['items'].update(minItems=1, maxItems=10)
    schemas['WorkspaceResponseDTO']['properties']['merchantPermissions'] = {
        'type': 'object', 'additionalProperties': {'type': 'array', 'items': {'type': 'string'}, 'uniqueItems': True}}
    schemas['MerchantInsightsResponseDTO']['properties']['healthStatus']['enum'] = ['HEALTHY', 'WATCH', 'ACTION_REQUIRED']
    schemas['RestockAlertResponseDTO']['properties']['urgency']['enum'] = ['CRITICAL', 'LOW', 'WATCH']
    schemas['PlatformGovernanceOverviewResponseDTO']['properties']['healthLevel']['enum'] = ['HEALTHY', 'ATTENTION', 'CRITICAL']
    schemas['GovernanceRiskAlertResponseDTO']['properties']['severity']['enum'] = ['HIGH', 'MEDIUM', 'LOW']
    schemas['ImageSearchResponseDTO']['properties']['mode']['enum'] = ['VISION_LLM', 'LOCAL_FALLBACK']
    reason_map = {'type': 'object', 'additionalProperties': {'$ref': '#/components/schemas/RecommendationReasonDTO'}}
    schemas['DiscoveryHomeResponseDTO']['properties']['recommendationReasons'] = deepcopy(reason_map)
    schemas['ProductRecommendationsResponseDTO']['properties']['recommendationReasons'] = deepcopy(reason_map)
    schemas['RecommendationReasonDTO']['required'] = ['code', 'label', 'detail']
    attrs_props = schemas['ProductAttributesDTO']['properties']
    for nullable_scalar in ('flavor', 'sugarLevel', 'caffeine', 'brand'):
        attrs_props[nullable_scalar] = {'type': ['string', 'null']}
    attrs_props['brand']['maxLength'] = 32
    for list_field in ('dietaryTags', 'scenarios', 'traits', 'tags'):
        attrs_props[list_field] = {'type': ['array', 'null'], 'items': {'type': 'string'}}
    attrs_props['tags'].update(maxItems=8, items={'type': 'string', 'maxLength': 16})


def success_data(row, schema):
    # 入驻审核驳回成功不产生 Merchant；其余非 Void 成功都必须返回实体。
    if row['method'] == 'POST' and row['path'] == '/api/v1/admin/merchant-applications/{applicationId}/review':
        return {'anyOf': [deepcopy(schema), {'type': 'null'}]}
    return schema


def query_enum(root, row, name):
    if name not in {'state', 'status', 'pickupState'}:
        return None
    controller = row['controller']
    if name == 'pickupState':
        return ['', *enum_codes(root, 'fulfillment/model/valobj/PickupStatusEnumVO')]
    source = {'OrderController.java': 'trading/model/valobj/OrderStatusEnumVO',
              'AfterSaleController.java': 'trading/model/valobj/AfterSaleStatusEnumVO',
              'FulfillmentController.java': 'fulfillment/model/valobj/PickupStatusEnumVO',
              'CatalogController.java': 'catalog/model/valobj/ProductStatusEnumVO'}.get(controller)
    return ['', *enum_codes(root, source)] if source else None
