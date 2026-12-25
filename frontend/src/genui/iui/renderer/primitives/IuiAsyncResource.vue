<script setup lang="ts">
defineProps<{
  id?: string;
  resourceId?: string;
  query?: string;
  label?: string;
  status?: string;
  data?: { title?: string; summary?: string; source?: string } | null;
}>();
</script>

<template>
  <div
    class="iui-async"
    :class="`iui-async--${status || 'loading'}`"
    :data-iui-id="id"
    :data-async-status="status || 'loading'"
    data-iui-component="AsyncResource"
  >
    <div class="iui-async__head">
      <span class="iui-async__badge">{{
        status === 'ready' ? 'ASYNC READY' : 'ASYNC LOADING'
      }}</span>
      <span class="iui-async__label">{{
        data?.title || label || resourceId || 'Async Resource'
      }}</span>
    </div>
    <p v-if="status === 'ready' && data?.summary" class="iui-async__body">{{ data.summary }}</p>
    <p v-else class="iui-async__skeleton">服务端正在异步预取资源 ({{ query || resourceId }})…</p>
  </div>
</template>
