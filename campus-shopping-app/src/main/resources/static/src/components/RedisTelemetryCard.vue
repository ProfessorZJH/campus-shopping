<script>
export default {
  name: 'RedisTelemetryCard',
  props: {
    telemetry: { type: Object, required: true },
    heading: { type: String, default: '系统运行与访问安全' },
    resolveProductTitle: { type: Function, required: true },
  },
};
</script>

<template>
  <section class="ops-card redis-telemetry-card">
    <div class="ops-card-header">
      <div class="telemetry-title-group">
        <h2>{{ heading }}</h2>
        <code v-if="telemetry.namespace" class="redis-ns-badge">{{ telemetry.namespace }}</code>
      </div>
      <div class="telemetry-nodes">
        <span class="status-tag" :class="telemetry.securityConnected ? 'tone-ok' : 'tone-warn'">
          <i></i>交易与会话服务：{{ telemetry.securityConnected ? '正常' : '降级' }}
        </span>
        <span class="status-tag" :class="telemetry.cacheConnected ? 'tone-ok' : 'tone-warn'">
          <i></i>商品缓存加速：{{ telemetry.cacheConnected ? '正常' : '降级' }}
        </span>
      </div>
    </div>
    <div class="redis-plane-grid">
      <div class="redis-plane-card is-security">
        <div class="redis-plane-head">
          <div class="redis-plane-title">
            <span
              class="plane-beacon"
              :class="telemetry.securityConnected ? 'online' : 'degraded'"
              aria-hidden="true"
            ></span>
            <strong>交易与安全协调节点</strong>
            <code class="plane-code-tag">SECURITY · SESSION</code>
          </div>
          <span class="status-tag" :class="telemetry.securityConnected ? 'tone-ok' : 'tone-warn'">
            {{ telemetry.securityConnected ? '运行正常' : '已降级' }}
          </span>
        </div>
        <p>负责登录会话、请求限流、防刷占单与取件码安全核验</p>
      </div>
      <div class="redis-plane-card is-cache">
        <div class="redis-plane-head">
          <div class="redis-plane-title">
            <span
              class="plane-beacon"
              :class="telemetry.cacheConnected ? 'online' : 'degraded'"
              aria-hidden="true"
            ></span>
            <strong>公开目录与热榜缓存节点</strong>
            <code class="plane-code-tag">CATALOG · REALTIME</code>
          </div>
          <span class="status-tag" :class="telemetry.cacheConnected ? 'tone-ok' : 'tone-warn'">
            {{ telemetry.cacheConnected ? '运行正常' : '回源运行' }}
          </span>
        </div>
        <p>负责在售商品展示加速、实时热搜统计与热销商品排行</p>
      </div>
    </div>
    <div class="telemetry-metrics">
      <div class="metric-security">
        <small class="metric-domain">安全防护</small><span>异常访问拦截</span
        ><strong>{{ telemetry.crawlerBlockedCount || 0 }}</strong>
      </div>
      <div class="metric-security">
        <small class="metric-domain">流量治理</small><span>高频请求限流</span
        ><strong>{{ telemetry.rateLimitedCount || 0 }}</strong>
      </div>
      <div class="metric-security">
        <small class="metric-domain">交易风控</small><span>异常占单拦截</span
        ><strong>{{ telemetry.orderBrushBlockedCount || 0 }}</strong>
      </div>
      <div class="metric-security">
        <small class="metric-domain">核销防爆破</small><span>输错码保护</span
        ><strong>{{ telemetry.pinLockoutCount || 0 }}</strong>
      </div>
      <div class="metric-realtime is-queue">
        <small class="metric-domain">延时队列</small><span>待超时关单</span
        ><strong :class="{ 'brand-text': (telemetry.delayedExpiryQueueSize || 0) > 0 }">{{
          telemetry.delayedExpiryQueueSize || 0
        }}</strong>
      </div>
      <div class="metric-realtime is-live">
        <small class="metric-domain">SSE 实时通道</small><span>在线接单门店</span
        ><strong>{{ telemetry.activeRealtimeSubscribers || 0 }}</strong>
      </div>
    </div>
    <div
      v-if="telemetry.topHotKeywords?.length || telemetry.topSellingProductIds?.length"
      class="telemetry-strips"
    >
      <div v-if="telemetry.topHotKeywords?.length" class="telemetry-strip">
        <span>热门搜索</span>
        <div class="telemetry-chips">
          <em v-for="kw in telemetry.topHotKeywords.slice(0, 8)" :key="kw">{{ kw }}</em>
        </div>
      </div>
      <div v-if="telemetry.topSellingProductIds?.length" class="telemetry-strip">
        <span>热销商品</span>
        <div class="telemetry-chips">
          <em v-for="pid in telemetry.topSellingProductIds.slice(0, 6)" :key="pid">{{
            resolveProductTitle(pid)
          }}</em>
        </div>
      </div>
    </div>
  </section>
</template>
