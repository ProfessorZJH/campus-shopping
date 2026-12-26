<script setup lang="ts">
import { inject, onBeforeUnmount, onErrorCaptured, onMounted, onUpdated, ref } from 'vue';
import type { SafePropValue, VNode } from '@iui/protocol/index.ts';
import { RENDER_METRICS_KEY } from './renderMetrics.ts';
import IuiBox from './primitives/IuiBox.vue';
import IuiProse from './primitives/IuiProse.vue';
import IuiStack from './primitives/IuiStack.vue';
import IuiRow from './primitives/IuiRow.vue';
import IuiGrid from './primitives/IuiGrid.vue';
import IuiText from './primitives/IuiText.vue';
import IuiHeading from './primitives/IuiHeading.vue';
import IuiSvg from './primitives/IuiSvg.vue';
import IuiMedia from './primitives/IuiMedia.vue';
import IuiButton from './primitives/IuiButton.vue';
import IuiSlider from './primitives/IuiSlider.vue';
import IuiInput from './primitives/IuiInput.vue';
import IuiSelect from './primitives/IuiSelect.vue';
import IuiCheckbox from './primitives/IuiCheckbox.vue';
import IuiSegmented from './primitives/IuiSegmented.vue';
import IuiStepper from './primitives/IuiStepper.vue';
import IuiPill from './primitives/IuiPill.vue';
import IuiMetric from './primitives/IuiMetric.vue';
import IuiProgress from './primitives/IuiProgress.vue';
import IuiSegmentedProgress from './primitives/IuiSegmentedProgress.vue';
import IuiTimer from './primitives/IuiTimer.vue';
import IuiBadge from './primitives/IuiBadge.vue';
import IuiBarChart from './primitives/IuiBarChart.vue';
import IuiLineChart from './primitives/IuiLineChart.vue';
import IuiDonutChart from './primitives/IuiDonutChart.vue';
import IuiTable from './primitives/IuiTable.vue';
import IuiTabs from './primitives/IuiTabs.vue';
import IuiSwitch from './primitives/IuiSwitch.vue';
import IuiDivider from './primitives/IuiDivider.vue';
import IuiAlert from './primitives/IuiAlert.vue';
import IuiAsyncResource from './primitives/IuiAsyncResource.vue';

const props = defineProps<{
  node: VNode;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const localError = ref<string | null>(null);
const metrics = inject(RENDER_METRICS_KEY, null);

onMounted(() => metrics?.onMount(props.node.id, props.node.component));
onUpdated(() => metrics?.onUpdate(props.node.id, props.node.component));
onBeforeUnmount(() => metrics?.onUnmount(props.node.id, props.node.component));

onErrorCaptured((err) => {
  localError.value = err instanceof Error ? err.message : String(err);
  return false;
});

function forwardDispatch(eventId: string, payload?: SafePropValue) {
  emit('dispatch', eventId, payload);
}
</script>

<template>
  <IuiAlert v-if="localError" tone="warning" title="局部组件已降级" :text="localError" />

  <IuiBox
    v-else-if="node.component === 'Box'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    @click="node.events?.onClick ? forwardDispatch(node.events.onClick) : undefined"
  >
    <GenUiNodeRenderer
      v-for="child in node.children ?? []"
      :key="child.id"
      :node="child"
      @dispatch="forwardDispatch"
    />
  </IuiBox>

  <IuiProse
    v-else-if="node.component === 'Prose'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  >
    <GenUiNodeRenderer
      v-for="child in node.children ?? []"
      :key="child.id"
      :node="child"
      @dispatch="forwardDispatch"
    />
  </IuiProse>

  <IuiSvg
    v-else-if="node.component === 'Svg'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :node="node"
    @dispatch="forwardDispatch"
  />

  <IuiMedia
    v-else-if="node.component === 'Media'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onClick"
    @dispatch="forwardDispatch"
  />

  <IuiStack
    v-else-if="node.component === 'Stack'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  >
    <GenUiNodeRenderer
      v-for="child in node.children ?? []"
      :key="child.id"
      :node="child"
      @dispatch="forwardDispatch"
    />
  </IuiStack>

  <IuiRow
    v-else-if="node.component === 'Row'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  >
    <GenUiNodeRenderer
      v-for="child in node.children ?? []"
      :key="child.id"
      :node="child"
      @dispatch="forwardDispatch"
    />
  </IuiRow>

  <IuiGrid
    v-else-if="node.component === 'Grid'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  >
    <GenUiNodeRenderer
      v-for="child in node.children ?? []"
      :key="child.id"
      :node="child"
      @dispatch="forwardDispatch"
    />
  </IuiGrid>

  <IuiText
    v-else-if="node.component === 'Text'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  >
    <template v-if="node.children && node.children.length > 0">
      <GenUiNodeRenderer
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        @dispatch="forwardDispatch"
      />
    </template>
  </IuiText>

  <IuiHeading
    v-else-if="node.component === 'Heading'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiButton
    v-else-if="node.component === 'Button'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onClick"
    @dispatch="forwardDispatch"
  />

  <IuiSlider
    v-else-if="node.component === 'Slider'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiInput
    v-else-if="node.component === 'Input'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange || node.events?.onInput"
    @dispatch="forwardDispatch"
  />

  <IuiSelect
    v-else-if="node.component === 'Select'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiCheckbox
    v-else-if="node.component === 'Checkbox'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiSegmented
    v-else-if="node.component === 'Segmented'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiStepper
    v-else-if="node.component === 'Stepper'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiPill
    v-else-if="node.component === 'Pill'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onClick"
    @dispatch="forwardDispatch"
  />

  <IuiMetric
    v-else-if="node.component === 'Metric'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiProgress
    v-else-if="node.component === 'Progress'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiSegmentedProgress
    v-else-if="node.component === 'SegmentedProgress'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiTimer
    v-else-if="node.component === 'Timer'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :on-toggle-event-id="node.events?.onToggle"
    :on-reset-event-id="node.events?.onReset"
    :on-skip-event-id="node.events?.onSkip"
    :on-complete-event-id="node.events?.onComplete"
    @dispatch="forwardDispatch"
  />

  <IuiBadge
    v-else-if="node.component === 'Badge'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiBarChart
    v-else-if="node.component === 'BarChart'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onSelect ?? node.events?.onClick"
    @dispatch="forwardDispatch"
  />

  <IuiLineChart
    v-else-if="node.component === 'LineChart'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onSelect ?? node.events?.onClick"
    @dispatch="forwardDispatch"
  />

  <IuiDonutChart
    v-else-if="node.component === 'DonutChart'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onSelect ?? node.events?.onClick"
    @dispatch="forwardDispatch"
  />

  <IuiTable
    v-else-if="node.component === 'Table'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiTabs
    v-else-if="node.component === 'Tabs'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiSwitch
    v-else-if="node.component === 'Switch'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
    :event-id="node.events?.onChange"
    @dispatch="forwardDispatch"
  />

  <IuiDivider
    v-else-if="node.component === 'Divider'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiAlert
    v-else-if="node.component === 'Alert'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />

  <IuiAsyncResource
    v-else-if="node.component === 'AsyncResource'"
    v-bind="node.props"
    :id="String(node.props.id ?? node.id)"
  />
</template>
