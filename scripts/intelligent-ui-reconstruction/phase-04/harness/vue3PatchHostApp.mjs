/**
 * Phase 04 Real Vue 3 (`vue@3.5.45`) Conversation Shell + Native `iui-ui-patch/1.0` DOM Patch Renderer
 * + Dedicated Web Worker QuickJS-NG 0.12.1 WASM Bridge.
 *
 * Strictly zero business-logic shortcuts:
 *   - Model programs compile via Phase 02 Incremental Compiler (`/api/compile`).
 *   - Model JS executes ONLY inside Dedicated Web Worker QuickJS-NG 0.12.1 WASM (`/dist/runtime/runtime.worker.js`).
 *   - Tree diffing & LIS minimal moves run ONLY in `@campus-shopping/intelligent-ui-reconciler`
 *     (`/dist/reconciler/reconciler.browser.js`, zero React, zero Vue VDOM diffing of model nodes).
 *   - Vue 3 (`createApp`, `defineComponent`, `onMounted`, `onUnmounted`, `getCurrentInstance`) hosts
 *     the Guide.vue-aligned unified Turn & Block lifecycle shell (`logicalMessageId` + `uiComponentInstanceId`)
 *     to verify streaming-to-persisted (`stream-xxx` / `blk-iui-drf_xxx` -> `msg-xxx` / `art-1`) zero-remount!
 */

import {
  createApp,
  defineComponent,
  getCurrentInstance,
  h,
  nextTick,
  onMounted,
  onUnmounted,
  reactive,
} from '/vendor/vue.esm.js';

import {
  BrowserDedicatedWorkerTransport,
  BrowserRuntimeHost,
} from '/dist/runtime/browserRuntimeHost.js';

import {
  ROOT_SCOPED_PARENT_ID,
  ReconcilerSessionManager,
  validateUiPatchBatch,
} from '/dist/reconciler/reconciler.browser.js';

const longTaskRecords = [];
if (typeof PerformanceObserver !== 'undefined') {
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTaskRecords.push({
          startTime: Number(entry.startTime.toFixed(2)),
          durationMs: Number(entry.duration.toFixed(2)),
          name: entry.name,
        });
      }
    });
    obs.observe({ entryTypes: ['longtask'] });
  } catch {
    // Supported in Chromium; safely ignored if disabled
  }
}

let hostObjectIdentitySeq = 0;
const domObjectIdentityWeakMap = new WeakMap();
function getDomObjectIdentityToken(el) {
  if (!el) return null;
  let tok = domObjectIdentityWeakMap.get(el);
  if (!tok) {
    hostObjectIdentitySeq += 1;
    tok = `dom-obj-${hostObjectIdentitySeq}`;
    domObjectIdentityWeakMap.set(el, tok);
  }
  return tok;
}

class NativeDomSessionPatchApplier {
  constructor(sessionId, stateIdentity, dispatchUiEventFn) {
    this.sessionId = sessionId;
    this.stateIdentity = stateIdentity;
    this.dispatchUiEventFn = dispatchUiEventFn;
    this.containerEl = null;

    this.currentRevision = 0;
    this.appliedBatchIds = new Set();
    this.appliedBatchHashesByRev = new Map();
    this.needsSnapshotResync = false;

    this.domByInstanceId = new Map(); // rendererInstanceId -> root HTMLElement of node
    this.controlElByInstanceId = new Map(); // rendererInstanceId -> interactive <input>/<select>/<button>
    this.nodeRecordByScopedId = new Map(); // scopedNodeId -> { snapshotMeta, el, controlEl }
    this.disposedDomWeakRefs = [];

    this.stats = {
      domNodeMountCount: 0,
      domNodeUnmountCount: 0,
      domMoveCount: 0,
      domReplaceCount: 0,
      propPatchCount: 0,
      textPatchCount: 0,
      duplicateBatchesIgnored: 0,
      staleBatchesRejected: 0,
      gapBatchesDetected: 0,
      snapshotRecoveriesApplied: 0,
      crossSessionBatchesRejected: 0,
    };
  }

  attachContainer(el) {
    this.containerEl = el;
  }

  applyUiPatchBatch(rawBatch) {
    const check = validateUiPatchBatch(rawBatch);
    if (!check.valid) {
      return { status: 'REJECTED_INVALID_PROTOCOL', reason: `${check.path}: ${check.reason}` };
    }
    const batch = check.batch;

    if (
      batch.sessionId !== this.sessionId ||
      batch.stateIdentity.tenantId !== this.stateIdentity.tenantId ||
      batch.stateIdentity.conversationId !== this.stateIdentity.conversationId ||
      batch.stateIdentity.messageId !== this.stateIdentity.messageId ||
      batch.stateIdentity.instanceId !== this.stateIdentity.instanceId
    ) {
      this.stats.crossSessionBatchesRejected += 1;
      return { status: 'REJECTED_IDENTITY_MISMATCH' };
    }

    if (
      this.appliedBatchIds.has(batch.patchBatchId) ||
      this.appliedBatchHashesByRev.get(batch.targetRevision) === batch.batchHash
    ) {
      this.stats.duplicateBatchesIgnored += 1;
      return { status: 'IGNORED_DUPLICATE_BATCH', currentRevision: this.currentRevision };
    }

    if (batch.deliveryKind === 'FULL_SNAPSHOT_RECOVERY') {
      if (batch.targetRevision < this.currentRevision) {
        this.stats.staleBatchesRejected += 1;
        return { status: 'REJECTED_STALE_BATCH', currentRevision: this.currentRevision };
      }
      this.rebuildFromFullSnapshot(batch.fullSnapshot);
      this.currentRevision = batch.targetRevision;
      this.needsSnapshotResync = false;
      this.appliedBatchIds.add(batch.patchBatchId);
      this.appliedBatchHashesByRev.set(batch.targetRevision, batch.batchHash);
      this.stats.snapshotRecoveriesApplied += 1;
      return { status: 'APPLIED_SNAPSHOT_RECOVERY', currentRevision: this.currentRevision };
    }

    if (batch.targetRevision <= this.currentRevision || batch.baseRevision < this.currentRevision) {
      this.stats.staleBatchesRejected += 1;
      return { status: 'REJECTED_STALE_BATCH', currentRevision: this.currentRevision };
    }

    if (batch.baseRevision > this.currentRevision || this.needsSnapshotResync) {
      this.needsSnapshotResync = true;
      this.stats.gapBatchesDetected += 1;
      return { status: 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT', currentRevision: this.currentRevision };
    }

    // Pre-validate all target nodes exist before mutating live DOM so a corrupt op cannot partially corrupt DOM
    for (const op of batch.operations) {
      if (
        (op.op === 'UPDATE_PROPS' ||
          op.op === 'REMOVE_PROPS' ||
          op.op === 'UPDATE_TEXT' ||
          op.op === 'UPDATE_EVENTS' ||
          op.op === 'REMOVE_EVENTS' ||
          op.op === 'TRANSITION_COMPLETION') &&
        !this.nodeRecordByScopedId.has(op.scopedNodeId)
      ) {
        this.needsSnapshotResync = true;
        return { status: 'ROLLED_BACK_ATOMIC', reason: `Missing target ${op.scopedNodeId}` };
      }
    }

    for (const op of batch.operations) {
      this.applyDomOperation(op);
    }

    this.currentRevision = batch.targetRevision;
    this.appliedBatchIds.add(batch.patchBatchId);
    this.appliedBatchHashesByRev.set(batch.targetRevision, batch.batchHash);
    return { status: 'APPLIED', currentRevision: this.currentRevision };
  }

  rebuildFromFullSnapshot(fullSnapshot) {
    if (!this.containerEl) return;
    for (const rec of this.nodeRecordByScopedId.values()) {
      this.disposedDomWeakRefs.push(new WeakRef(rec.el));
    }
    this.nodeRecordByScopedId.clear();
    this.domByInstanceId.clear();
    this.controlElByInstanceId.clear();
    this.containerEl.replaceChildren();
    for (const rootSnap of fullSnapshot?.roots ?? []) {
      const el = this.mountSnapshotSubtree(rootSnap);
      this.containerEl.appendChild(el);
    }
  }

  resolveParentContainerDom(parentScopedNodeId) {
    if (parentScopedNodeId === null || parentScopedNodeId === ROOT_SCOPED_PARENT_ID) {
      return this.containerEl;
    }
    const parentRec = this.nodeRecordByScopedId.get(parentScopedNodeId);
    return parentRec ? parentRec.childrenHostEl : null;
  }

  applyDomOperation(op) {
    switch (op.op) {
      case 'MOUNT_NODE': {
        if (!this.containerEl) return;
        const el = this.mountSnapshotSubtree(op.node);
        const refNode = this.containerEl.children[op.rootIndex] ?? null;
        this.containerEl.insertBefore(el, refNode);
        break;
      }

      case 'INSERT_NODE': {
        const parentDom = this.resolveParentContainerDom(op.parentScopedNodeId);
        if (!parentDom) return;
        const el = this.mountSnapshotSubtree(op.node);
        const anchorRec = op.anchorScopedNodeId
          ? this.nodeRecordByScopedId.get(op.anchorScopedNodeId)
          : null;
        parentDom.insertBefore(el, anchorRec ? anchorRec.el : null);
        break;
      }

      case 'REMOVE_NODE': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        rec.el.remove();
        this.cleanupRemovedSubtreeRecords(op.scopedNodeId);
        break;
      }

      case 'MOVE_NODE': {
        const parentDom = this.resolveParentContainerDom(op.parentScopedNodeId);
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!parentDom || !rec) return;
        const anchorRec = op.anchorScopedNodeId
          ? this.nodeRecordByScopedId.get(op.anchorScopedNodeId)
          : null;
        const anchorEl = anchorRec ? anchorRec.el : null;

        // Capture active focus, selection, and scroll state inside moved subtree so Chromium's
        // `insertBefore` reparenting does not drop focus or selection!
        const prevActive = document.activeElement;
        const hadFocusInside = Boolean(prevActive && rec.el.contains(prevActive));
        let savedSel = null;
        if (hadFocusInside && prevActive instanceof HTMLInputElement && prevActive.type === 'text') {
          savedSel = {
            start: prevActive.selectionStart,
            end: prevActive.selectionEnd,
            dir: prevActive.selectionDirection || 'none',
          };
        }
        const savedScrollTop = rec.childrenHostEl.scrollTop;
        const savedScrollLeft = rec.childrenHostEl.scrollLeft;

        parentDom.insertBefore(rec.el, anchorEl);
        this.stats.domMoveCount += 1;

        if (savedScrollTop > 0) rec.childrenHostEl.scrollTop = savedScrollTop;
        if (savedScrollLeft > 0) rec.childrenHostEl.scrollLeft = savedScrollLeft;
        if (hadFocusInside && prevActive instanceof HTMLElement && document.activeElement !== prevActive) {
          prevActive.focus({ preventScroll: true });
          if (savedSel && prevActive instanceof HTMLInputElement && savedSel.start !== null && savedSel.end !== null) {
            prevActive.setSelectionRange(savedSel.start, savedSel.end, savedSel.dir);
          }
        }
        break;
      }

      case 'REPLACE_NODE': {
        const oldRec = this.nodeRecordByScopedId.get(op.oldScopedNodeId);
        if (!oldRec) return;
        const newEl = this.mountSnapshotSubtree(op.newNode);
        oldRec.el.replaceWith(newEl);
        this.cleanupRemovedSubtreeRecords(op.oldScopedNodeId);
        this.stats.domReplaceCount += 1;
        break;
      }

      case 'UPDATE_PROPS': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        Object.assign(rec.props, op.props);
        this.patchDomPropsInPlace(rec, op.props, op.interactionHints);
        this.stats.propPatchCount += 1;
        break;
      }

      case 'REMOVE_PROPS': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        for (const k of op.propNames) {
          delete rec.props[k];
        }
        this.removeDomPropsInPlace(rec, op.propNames);
        break;
      }

      case 'UPDATE_TEXT': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        rec.textContent = op.textContent;
        rec.el.textContent = op.textContent;
        this.stats.textPatchCount += 1;
        break;
      }

      case 'UPDATE_EVENTS': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        Object.assign(rec.events, op.events);
        rec.mountedGeneration = op.mountedGeneration;
        break;
      }

      case 'REMOVE_EVENTS': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        for (const k of op.eventNames) {
          delete rec.events[k];
        }
        break;
      }

      case 'REORDER_CHILDREN': {
        const rec =
          op.parentScopedNodeId === ROOT_SCOPED_PARENT_ID
            ? null
            : this.nodeRecordByScopedId.get(op.parentScopedNodeId);
        if (rec) {
          rec.childScopedIds = [...op.nextChildOrder];
        }
        break;
      }

      case 'TRANSITION_COMPLETION': {
        const rec = this.nodeRecordByScopedId.get(op.scopedNodeId);
        if (!rec) return;
        rec.el.dataset.completionStatus = op.completionStatus;
        rec.el.dataset.syntheticAutoClosed = String(op.syntheticAutoClosed);
        break;
      }

      case 'DISPOSE_TREE': {
        for (const rec of this.nodeRecordByScopedId.values()) {
          this.disposedDomWeakRefs.push(new WeakRef(rec.el));
        }
        this.nodeRecordByScopedId.clear();
        this.domByInstanceId.clear();
        this.controlElByInstanceId.clear();
        if (this.containerEl) {
          this.containerEl.replaceChildren();
        }
        break;
      }
    }
  }

  cleanupRemovedSubtreeRecords(scopedNodeId) {
    const rec = this.nodeRecordByScopedId.get(scopedNodeId);
    if (!rec) return;
    for (const childId of rec.childScopedIds) {
      this.cleanupRemovedSubtreeRecords(childId);
    }
    this.nodeRecordByScopedId.delete(scopedNodeId);
    this.domByInstanceId.delete(rec.rendererInstanceId);
    this.controlElByInstanceId.delete(rec.rendererInstanceId);
    this.disposedDomWeakRefs.push(new WeakRef(rec.el));
    this.stats.domNodeUnmountCount += 1;
  }

  mountSnapshotSubtree(snap) {
    const { el, childrenHostEl, controlEl, subEls } = this.createDomElementForNode(snap);
    el.dataset.scopedId = snap.scopedNodeId;
    el.dataset.instanceId = snap.rendererInstanceId;
    el.dataset.generation = String(snap.mountedGeneration);
    el.dataset.nodeKind = snap.nodeKind;
    if (snap.componentType) el.dataset.componentType = snap.componentType;
    if (snap.localKey && snap.localKey.kind !== 'none') {
      el.dataset.localKey = String(snap.localKey.value);
    }
    el.dataset.completionStatus = snap.completionStatus;
    el.dataset.syntheticAutoClosed = String(snap.syntheticAutoClosed);
    getDomObjectIdentityToken(el);
    if (controlEl) getDomObjectIdentityToken(controlEl);

    const rec = {
      scopedNodeId: snap.scopedNodeId,
      rendererInstanceId: snap.rendererInstanceId,
      mountedGeneration: snap.mountedGeneration,
      nodeKind: snap.nodeKind,
      componentType: snap.componentType,
      localKey: snap.localKey,
      props: { ...snap.props },
      events: { ...snap.events },
      textContent: snap.textContent,
      el,
      childrenHostEl,
      controlEl,
      subEls,
      childScopedIds: snap.children.map((c) => c.scopedNodeId),
      isComposing: false,
      activePointerId: null,
    };

    this.nodeRecordByScopedId.set(snap.scopedNodeId, rec);
    this.domByInstanceId.set(snap.rendererInstanceId, el);
    if (controlEl) {
      this.controlElByInstanceId.set(snap.rendererInstanceId, controlEl);
    }
    this.stats.domNodeMountCount += 1;

    for (const childSnap of snap.children) {
      const childEl = this.mountSnapshotSubtree(childSnap);
      childrenHostEl.appendChild(childEl);
    }

    this.attachInteractiveListeners(rec);
    return el;
  }

  createDomElementForNode(snap) {
    if (snap.nodeKind === 'error') {
      const errEl = document.createElement('div');
      errEl.className = 'iui-isolated-error';
      errEl.textContent =
        snap.isolatedDiagnostic?.message ?? `[Isolated Error] ${snap.compilerNodeId}`;
      return { el: errEl, childrenHostEl: errEl, controlEl: null, subEls: {} };
    }

    if (snap.nodeKind === 'text' || snap.nodeKind === 'markdown') {
      const el = document.createElement(snap.nodeKind === 'markdown' ? 'p' : 'span');
      el.className = snap.nodeKind === 'markdown' ? 'iui-markdown' : 'iui-text';
      el.textContent = snap.textContent ?? '';
      return { el, childrenHostEl: el, controlEl: null, subEls: {} };
    }

    if (snap.nodeKind === 'fragment') {
      const fragWrap = document.createElement('div');
      fragWrap.className = 'iui-fragment';
      fragWrap.style.display = 'contents';
      return { el: fragWrap, childrenHostEl: fragWrap, controlEl: null, subEls: {} };
    }

    const type = snap.componentType;
    const props = snap.props ?? {};

    if (type === 'Slider') {
      const box = document.createElement('div');
      box.className = 'iui-slider-box';
      const labelEl = document.createElement('label');
      labelEl.className = 'iui-slider-label';
      labelEl.textContent = props.label ? String(props.label) : '';
      const row = document.createElement('div');
      row.className = 'iui-slider-row';
      const range = document.createElement('input');
      range.type = 'range';
      range.min = String(props.min ?? 0);
      range.max = String(props.max ?? 100);
      range.step = String(props.step ?? 1);
      range.value = String(props.value ?? props.min ?? 0);
      range.disabled = Boolean(props.disabled);
      const valBadge = document.createElement('span');
      valBadge.className = 'iui-slider-val';
      valBadge.textContent = `${range.value}${props.unit ? String(props.unit) : ''}`;
      row.append(range, valBadge);
      box.append(labelEl, row);
      return {
        el: box,
        childrenHostEl: box,
        controlEl: range,
        subEls: { labelEl, valBadge },
      };
    }

    if (type === 'Input') {
      const box = document.createElement('div');
      box.className = 'iui-input-box';
      const labelEl = document.createElement('label');
      labelEl.className = 'iui-input-label';
      labelEl.textContent = props.label ? String(props.label) : '';
      const input = document.createElement('input');
      input.type = props.type === 'number' ? 'number' : props.type === 'search' ? 'search' : 'text';
      input.placeholder = props.placeholder ? String(props.placeholder) : '';
      if (props.maxLength !== undefined) input.maxLength = Number(props.maxLength);
      input.value = props.value !== undefined && props.value !== null ? String(props.value) : '';
      input.disabled = Boolean(props.disabled);
      box.append(labelEl, input);
      return {
        el: box,
        childrenHostEl: box,
        controlEl: input,
        subEls: { labelEl },
      };
    }

    if (type === 'Checkbox') {
      const lbl = document.createElement('label');
      lbl.className = 'iui-checkbox';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(props.checked);
      cb.disabled = Boolean(props.disabled);
      const span = document.createElement('span');
      span.textContent = props.label ? String(props.label) : '';
      lbl.append(cb, span);
      return {
        el: lbl,
        childrenHostEl: lbl,
        controlEl: cb,
        subEls: { labelEl: span },
      };
    }

    if (type === 'Select') {
      const box = document.createElement('div');
      box.className = 'iui-select-box';
      const labelEl = document.createElement('label');
      labelEl.textContent = props.label ? String(props.label) : '';
      const sel = document.createElement('select');
      this.populateSelectOptions(sel, props.options, props.value);
      sel.disabled = Boolean(props.disabled);
      box.append(labelEl, sel);
      return {
        el: box,
        childrenHostEl: box,
        controlEl: sel,
        subEls: { labelEl },
      };
    }

    if (type === 'Button') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'iui-btn';
      btn.dataset.variant = String(props.variant ?? 'secondary');
      btn.disabled = Boolean(props.disabled);
      return { el: btn, childrenHostEl: btn, controlEl: btn, subEls: {} };
    }

    if (type === 'Metric') {
      const wrap = document.createElement('div');
      wrap.className = 'iui-metric';
      const lbl = document.createElement('span');
      lbl.className = 'iui-metric-label';
      lbl.textContent = String(props.label ?? '');
      const val = document.createElement('span');
      val.className = 'iui-metric-val';
      val.textContent = `${String(props.value ?? '')}${props.unit ? String(props.unit) : ''}`;
      wrap.append(lbl, val);
      return { el: wrap, childrenHostEl: wrap, controlEl: null, subEls: { labelEl: lbl, valEl: val } };
    }

    if (type === 'Card') {
      const card = document.createElement('section');
      card.className = 'iui-card iui-card-scrollable';
      const titleEl = document.createElement('div');
      titleEl.className = 'iui-card-title';
      titleEl.textContent = props.title ? String(props.title) : '';
      titleEl.style.display = props.title ? '' : 'none';
      const subEl = document.createElement('div');
      subEl.className = 'iui-card-subtitle';
      subEl.textContent = props.subtitle ? String(props.subtitle) : '';
      subEl.style.display = props.subtitle ? '' : 'none';
      const bodyEl = document.createElement('div');
      bodyEl.className = 'iui-card-body iui-stack';
      card.append(titleEl, subEl, bodyEl);
      return { el: card, childrenHostEl: bodyEl, controlEl: null, subEls: { titleEl, subEl } };
    }

    if (type === 'Row') {
      const row = document.createElement('div');
      row.className = 'iui-row';
      return { el: row, childrenHostEl: row, controlEl: null, subEls: {} };
    }

    if (type === 'Badge') {
      const b = document.createElement('span');
      b.className = 'iui-badge';
      if (props.tone) b.dataset.tone = String(props.tone);
      return { el: b, childrenHostEl: b, controlEl: null, subEls: {} };
    }

    if (type === 'CommerceIntentBar') {
      const bar = document.createElement('div');
      bar.className = 'iui-commerce-bar';
      const txt = document.createElement('span');
      txt.textContent = `${String(props.label ?? '核对权威报价并加入购物车')} (${Array.isArray(props.items) ? props.items.length : 0} 项待用户确认，AI 零写权限)`;
      bar.appendChild(txt);
      return { el: bar, childrenHostEl: bar, controlEl: null, subEls: { labelEl: txt } };
    }

    const generic = document.createElement('div');
    generic.className = type === 'Stack' ? 'iui-stack' : 'iui-generic';
    return { el: generic, childrenHostEl: generic, controlEl: null, subEls: {} };
  }

  populateSelectOptions(sel, options, selectedVal) {
    sel.replaceChildren();
    if (Array.isArray(options)) {
      for (const opt of options) {
        const o = document.createElement('option');
        if (opt && typeof opt === 'object') {
          o.value = String(opt.value ?? '');
          o.textContent = String(opt.label ?? opt.value ?? '');
        } else {
          o.value = String(opt ?? '');
          o.textContent = String(opt ?? '');
        }
        sel.appendChild(o);
      }
    }
    if (selectedVal !== undefined && selectedVal !== null) {
      sel.value = String(selectedVal);
    }
  }

  patchDomPropsInPlace(rec, changedProps, interactionHints) {
    const type = rec.componentType;
    const ctrl = rec.controlEl;
    const shielded = new Set(interactionHints?.shieldedProps ?? []);

    if (type === 'Slider' && ctrl instanceof HTMLInputElement) {
      if ('label' in changedProps && rec.subEls.labelEl) {
        rec.subEls.labelEl.textContent = String(changedProps.label ?? '');
      }
      if ('min' in changedProps) ctrl.min = String(changedProps.min);
      if ('max' in changedProps) ctrl.max = String(changedProps.max);
      if ('step' in changedProps) ctrl.step = String(changedProps.step);
      if ('disabled' in changedProps) ctrl.disabled = Boolean(changedProps.disabled);
      if (
        'value' in changedProps &&
        !shielded.has('value') &&
        rec.activePointerId === null
      ) {
        const nextStr = String(changedProps.value);
        if (ctrl.value !== nextStr) {
          ctrl.value = nextStr;
        }
      }
      if (rec.subEls.valBadge) {
        rec.subEls.valBadge.textContent = `${ctrl.value}${rec.props.unit ? String(rec.props.unit) : ''}`;
      }
      return;
    }

    if (type === 'Input' && ctrl instanceof HTMLInputElement) {
      if ('label' in changedProps && rec.subEls.labelEl) {
        rec.subEls.labelEl.textContent = String(changedProps.label ?? '');
      }
      if ('placeholder' in changedProps) {
        ctrl.placeholder = String(changedProps.placeholder ?? '');
      }
      if ('disabled' in changedProps) {
        ctrl.disabled = Boolean(changedProps.disabled);
      }
      if ('maxLength' in changedProps) {
        ctrl.maxLength = Number(changedProps.maxLength);
      }
      if (
        'value' in changedProps &&
        !shielded.has('value') &&
        !rec.isComposing
      ) {
        const nextStr = changedProps.value === null || changedProps.value === undefined
          ? ''
          : String(changedProps.value);
        if (ctrl.value !== nextStr) {
          const isFocused = document.activeElement === ctrl;
          const prevStart = isFocused ? ctrl.selectionStart : null;
          const prevEnd = isFocused ? ctrl.selectionEnd : null;
          const prevDir = isFocused ? ctrl.selectionDirection || 'none' : 'none';
          ctrl.value = nextStr;
          if (isFocused && prevStart !== null && prevEnd !== null) {
            const clampedStart = Math.min(prevStart, nextStr.length);
            const clampedEnd = Math.min(prevEnd, nextStr.length);
            ctrl.setSelectionRange(clampedStart, clampedEnd, prevDir);
          }
        }
      }
      return;
    }

    if (type === 'Checkbox' && ctrl instanceof HTMLInputElement) {
      if ('label' in changedProps && rec.subEls.labelEl) {
        rec.subEls.labelEl.textContent = String(changedProps.label ?? '');
      }
      if ('disabled' in changedProps) ctrl.disabled = Boolean(changedProps.disabled);
      if ('checked' in changedProps && !shielded.has('checked')) {
        ctrl.checked = Boolean(changedProps.checked);
      }
      return;
    }

    if (type === 'Select' && ctrl instanceof HTMLSelectElement) {
      if ('label' in changedProps && rec.subEls.labelEl) {
        rec.subEls.labelEl.textContent = String(changedProps.label ?? '');
      }
      if ('options' in changedProps) {
        this.populateSelectOptions(ctrl, changedProps.options, rec.props.value);
      }
      if ('value' in changedProps && !shielded.has('value')) {
        ctrl.value = String(changedProps.value ?? '');
      }
      return;
    }

    if (type === 'Metric') {
      if ('label' in changedProps && rec.subEls.labelEl) {
        rec.subEls.labelEl.textContent = String(changedProps.label ?? '');
      }
      if (('value' in changedProps || 'unit' in changedProps) && rec.subEls.valEl) {
        rec.subEls.valEl.textContent = `${String(rec.props.value ?? '')}${rec.props.unit ? String(rec.props.unit) : ''}`;
      }
      return;
    }

    if (type === 'Card') {
      if ('title' in changedProps && rec.subEls.titleEl) {
        rec.subEls.titleEl.textContent = String(changedProps.title ?? '');
        rec.subEls.titleEl.style.display = changedProps.title ? '' : 'none';
      }
      if ('subtitle' in changedProps && rec.subEls.subEl) {
        rec.subEls.subEl.textContent = String(changedProps.subtitle ?? '');
        rec.subEls.subEl.style.display = changedProps.subtitle ? '' : 'none';
      }
      return;
    }

    if (type === 'Badge' && 'tone' in changedProps) {
      rec.el.dataset.tone = String(changedProps.tone ?? '');
    }
  }

  removeDomPropsInPlace(rec, propNames) {
    for (const k of propNames) {
      if (rec.componentType === 'Card' && k === 'subtitle' && rec.subEls.subEl) {
        rec.subEls.subEl.textContent = '';
        rec.subEls.subEl.style.display = 'none';
      } else if (rec.componentType === 'Input' && k === 'placeholder' && rec.controlEl) {
        rec.controlEl.placeholder = '';
      }
    }
  }

  attachInteractiveListeners(rec) {
    const type = rec.componentType;
    const ctrl = rec.controlEl;

    if (type === 'Card') {
      rec.el.addEventListener('scroll', () => {
        this.dispatchUiEventFn({
          kind: 'EPHEMERAL_SCROLL',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          scrollTop: rec.el.scrollTop,
          scrollLeft: rec.el.scrollLeft,
        });
      });
    }

    if (!ctrl) return;

    if (type === 'Button') {
      ctrl.addEventListener('click', () => {
        const ev = rec.events.onClick;
        if (!ev) return;
        void this.dispatchUiEventFn({
          kind: 'UI_EVENT',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          eventName: 'onClick',
          eventId: ev.eventId,
          payload: undefined,
        });
      });
      return;
    }

    if (type === 'Slider' && ctrl instanceof HTMLInputElement) {
      const computeSliderValFromPointer = (clientX) => {
        const rect = ctrl.getBoundingClientRect();
        if (rect.width <= 0) return Number(ctrl.value);
        const min = Number(ctrl.min || 0);
        const max = Number(ctrl.max || 100);
        const step = Number(ctrl.step || 1);
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const raw = min + ratio * (max - min);
        const snapped = min + Math.round((raw - min) / step) * step;
        return Math.max(min, Math.min(max, Number(snapped.toFixed(6))));
      };

      ctrl.addEventListener('pointerdown', (e) => {
        rec.activePointerId = e.pointerId;
        try {
          ctrl.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic pointer events without OS pointer entry may throw; tracked explicitly
        }
        const nextVal = computeSliderValFromPointer(e.clientX);
        ctrl.value = String(nextVal);
        if (rec.subEls.valBadge) {
          rec.subEls.valBadge.textContent = `${ctrl.value}${rec.props.unit ? String(rec.props.unit) : ''}`;
        }
        void this.dispatchUiEventFn({
          kind: 'POINTER_DRAG_START',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          pointerId: e.pointerId,
          hasNativePointerCapture: ctrl.hasPointerCapture?.(e.pointerId) ?? false,
          value: nextVal,
          eventId: rec.events.onChange?.eventId ?? null,
        });
      });

      ctrl.addEventListener('pointermove', (e) => {
        if (rec.activePointerId !== e.pointerId) return;
        const nextVal = computeSliderValFromPointer(e.clientX);
        if (Number(ctrl.value) === nextVal) return;
        ctrl.value = String(nextVal);
        if (rec.subEls.valBadge) {
          rec.subEls.valBadge.textContent = `${ctrl.value}${rec.props.unit ? String(rec.props.unit) : ''}`;
        }
        void this.dispatchUiEventFn({
          kind: 'POINTER_DRAG_MOVE',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          pointerId: e.pointerId,
          hasNativePointerCapture: ctrl.hasPointerCapture?.(e.pointerId) ?? false,
          value: nextVal,
          eventId: rec.events.onChange?.eventId ?? null,
        });
      });

      const endPointer = (e) => {
        if (rec.activePointerId !== e.pointerId) return;
        const pid = e.pointerId;
        rec.activePointerId = null;
        if (ctrl.hasPointerCapture?.(pid)) {
          try {
            ctrl.releasePointerCapture(pid);
          } catch {
            // ignore
          }
        }
        void this.dispatchUiEventFn({
          kind: 'POINTER_DRAG_END',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          pointerId: pid,
        });
      };

      ctrl.addEventListener('pointerup', endPointer);
      ctrl.addEventListener('pointercancel', endPointer);

      ctrl.addEventListener('input', () => {
        if (rec.activePointerId !== null) return; // Already dispatched via pointer drag
        const nextVal = Number(ctrl.value);
        if (rec.subEls.valBadge) {
          rec.subEls.valBadge.textContent = `${ctrl.value}${rec.props.unit ? String(rec.props.unit) : ''}`;
        }
        const ev = rec.events.onChange;
        if (!ev) return;
        void this.dispatchUiEventFn({
          kind: 'UI_EVENT',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          eventName: 'onChange',
          eventId: ev.eventId,
          propName: 'value',
          payload: nextVal,
        });
      });
      return;
    }

    if (type === 'Input' && ctrl instanceof HTMLInputElement) {
      const syncSelection = () => {
        this.dispatchUiEventFn({
          kind: 'EPHEMERAL_SELECTION',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          selectionStart: ctrl.selectionStart,
          selectionEnd: ctrl.selectionEnd,
          selectionDirection: ctrl.selectionDirection || 'none',
        });
      };

      ctrl.addEventListener('focus', () => {
        this.dispatchUiEventFn({
          kind: 'EPHEMERAL_FOCUS',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          selectionStart: ctrl.selectionStart,
          selectionEnd: ctrl.selectionEnd,
        });
      });

      ctrl.addEventListener('blur', () => {
        this.dispatchUiEventFn({
          kind: 'EPHEMERAL_BLUR',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
        });
      });

      ctrl.addEventListener('keyup', syncSelection);
      ctrl.addEventListener('mouseup', syncSelection);
      ctrl.addEventListener('select', syncSelection);

      ctrl.addEventListener('compositionstart', () => {
        rec.isComposing = true;
        this.dispatchUiEventFn({
          kind: 'IME_START',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          buffer: ctrl.value,
          selectionStart: ctrl.selectionStart,
          selectionEnd: ctrl.selectionEnd,
        });
      });

      ctrl.addEventListener('compositionupdate', (e) => {
        rec.isComposing = true;
        this.dispatchUiEventFn({
          kind: 'IME_UPDATE',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          buffer: ctrl.value || e.data || '',
          selectionStart: ctrl.selectionStart,
          selectionEnd: ctrl.selectionEnd,
        });
      });

      ctrl.addEventListener('compositionend', () => {
        rec.isComposing = false;
        const ev = rec.events.onChange;
        void this.dispatchUiEventFn({
          kind: 'IME_END',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          committedText: ctrl.value,
          eventId: ev?.eventId ?? null,
          selectionStart: ctrl.selectionStart,
          selectionEnd: ctrl.selectionEnd,
        });
      });

      ctrl.addEventListener('input', (e) => {
        if (rec.isComposing || e.isComposing) return;
        const ev = rec.events.onChange;
        if (!ev) return;
        void this.dispatchUiEventFn({
          kind: 'UI_EVENT',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          eventName: 'onChange',
          eventId: ev.eventId,
          propName: 'value',
          payload: ctrl.value,
          selectionStart: ctrl.selectionStart,
          selectionEnd: ctrl.selectionEnd,
        });
      });
      return;
    }

    if (type === 'Checkbox' && ctrl instanceof HTMLInputElement) {
      ctrl.addEventListener('change', () => {
        const ev = rec.events.onChange;
        if (!ev) return;
        void this.dispatchUiEventFn({
          kind: 'UI_EVENT',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          eventName: 'onChange',
          eventId: ev.eventId,
          propName: 'checked',
          payload: ctrl.checked,
        });
      });
      return;
    }

    if (type === 'Select' && ctrl instanceof HTMLSelectElement) {
      ctrl.addEventListener('change', () => {
        const ev = rec.events.onChange;
        if (!ev) return;
        void this.dispatchUiEventFn({
          kind: 'UI_EVENT',
          sessionId: this.sessionId,
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          eventName: 'onChange',
          eventId: ev.eventId,
          propName: 'value',
          payload: ctrl.value,
        });
      });
    }
  }
}

// ============================================================================
// Vue 3 (`vue@3.5.45`) Unified Guide Conversation Shell
// ============================================================================
const vueLifecycleTelemetry = {
  turnMounts: 0,
  turnUnmounts: 0,
  blockMounts: 0,
  blockUnmounts: 0,
  blockInstanceUidByComponentId: {},
  turnInstanceUidByLogicalId: {},
};

const appState = reactive({
  turns: [],
});

const patchAppliersBySession = new Map();
const pendingEventsPromises = new Set();
const draftIntentsLogBySession = new Map();
const eventExecutionLog = [];
const pointerCaptureObservations = [];

let runtimeHost = null;
let reconcilerMgr = null;

const IuiNativeBlockComponent = defineComponent({
  name: 'IuiNativeBlockComponent',
  props: {
    uiComponentInstanceId: { type: String, required: true },
    blockKind: { type: String, required: true },
    runtimeSessionId: { type: String, default: null },
    markdownText: { type: String, default: '' },
  },
  setup(props) {
    const inst = getCurrentInstance();
    let hostDiv = null;

    onMounted(() => {
      vueLifecycleTelemetry.blockMounts += 1;
      vueLifecycleTelemetry.blockInstanceUidByComponentId[props.uiComponentInstanceId] =
        inst ? inst.uid : -1;
      if (props.blockKind === 'intelligent_ui' && props.runtimeSessionId && hostDiv) {
        const applier = patchAppliersBySession.get(props.runtimeSessionId);
        if (applier) {
          applier.attachContainer(hostDiv);
        }
      }
    });

    onUnmounted(() => {
      vueLifecycleTelemetry.blockUnmounts += 1;
    });

    return () => {
      if (props.blockKind === 'markdown') {
        return h(
          'div',
          {
            class: 'iui-block-mount iui-md-block',
            'data-ui-component-id': props.uiComponentInstanceId,
          },
          props.markdownText,
        );
      }
      return h('div', {
        class: 'iui-block-mount iui-native-patch-stage',
        'data-ui-component-id': props.uiComponentInstanceId,
        'data-runtime-session-id': props.runtimeSessionId ?? '',
        ref: (el) => {
          hostDiv = el;
          if (el && props.runtimeSessionId) {
            const applier = patchAppliersBySession.get(props.runtimeSessionId);
            if (applier && applier.containerEl !== el) {
              applier.attachContainer(el);
            }
          }
        },
      });
    };
  },
});

const GuideTurnRowComponent = defineComponent({
  name: 'GuideTurnRowComponent',
  props: {
    turn: { type: Object, required: true },
  },
  setup(props) {
    const inst = getCurrentInstance();
    onMounted(() => {
      vueLifecycleTelemetry.turnMounts += 1;
      vueLifecycleTelemetry.turnInstanceUidByLogicalId[props.turn.logicalMessageId] =
        inst ? inst.uid : -1;
    });
    onUnmounted(() => {
      vueLifecycleTelemetry.turnUnmounts += 1;
    });
    return () =>
      h(
        'article',
        {
          class: 'guide-turn-row',
          'data-logical-message-id': props.turn.logicalMessageId,
          'data-phase': props.turn.phase,
          'data-ephemeral-stream-id': props.turn.ephemeralStreamId,
          'data-persisted-message-id': props.turn.persistedServerMessageId ?? '',
        },
        [
          h('div', { class: 'guide-turn-meta' }, [
            h('span', null, `phase=${props.turn.phase}`),
            h('span', null, `logical=${props.turn.logicalMessageId}`),
            h('span', null, `stream=${props.turn.ephemeralStreamId}`),
            h('span', null, `persisted=${props.turn.persistedServerMessageId ?? 'pending'}`),
          ]),
          ...props.turn.blocks.map((blk) =>
            h(IuiNativeBlockComponent, {
              key: blk.uiComponentInstanceId,
              uiComponentInstanceId: blk.uiComponentInstanceId,
              blockKind: blk.blockKind,
              runtimeSessionId: blk.runtimeSessionId,
              markdownText: blk.markdownText ?? '',
            }),
          ),
        ],
      );
  },
});

const GuideFeedApp = defineComponent({
  name: 'GuideFeedApp',
  setup() {
    return () =>
      h(
        'section',
        { class: 'guide-conversation-feed' },
        appState.turns.map((t) =>
          h(GuideTurnRowComponent, {
            key: t.logicalMessageId,
            turn: t,
          }),
        ),
      );
  },
});

createApp(GuideFeedApp).mount('#vue-guide-app');

async function handleAdapterAction(msg) {
  if (!reconcilerMgr || !runtimeHost) return null;
  const sessionId = msg.sessionId;
  if (reconcilerMgr.isSessionDisposed(sessionId)) return { rejected: 'SESSION_DISPOSED' };

  let arbiter;
  try {
    arbiter = reconcilerMgr.getArbiter(sessionId);
  } catch {
    return { rejected: 'UNKNOWN_SESSION' };
  }

  if (msg.kind === 'EPHEMERAL_FOCUS') {
    arbiter.recordFocus(msg);
    return { ok: true };
  }
  if (msg.kind === 'EPHEMERAL_BLUR') {
    arbiter.recordBlur(msg.scopedNodeId, msg.rendererInstanceId);
    return { ok: true };
  }
  if (msg.kind === 'EPHEMERAL_SELECTION') {
    arbiter.updateSelection(msg);
    return { ok: true };
  }
  if (msg.kind === 'EPHEMERAL_SCROLL') {
    arbiter.updateScrollPosition(msg);
    return { ok: true };
  }
  if (msg.kind === 'IME_START') {
    arbiter.beginComposition({
      scopedNodeId: msg.scopedNodeId,
      rendererInstanceId: msg.rendererInstanceId,
      mountedGeneration: msg.mountedGeneration,
      initialBuffer: msg.buffer,
      selectionStart: msg.selectionStart,
      selectionEnd: msg.selectionEnd,
    });
    return { ok: true };
  }
  if (msg.kind === 'IME_UPDATE') {
    arbiter.updateComposition({
      scopedNodeId: msg.scopedNodeId,
      rendererInstanceId: msg.rendererInstanceId,
      compositionBuffer: msg.buffer,
      selectionStart: msg.selectionStart,
      selectionEnd: msg.selectionEnd,
    });
    return { ok: true };
  }

  const dispatchRuntimeEvent = async (eventName, eventId, payload, propName, extra = {}) => {
    const prep = reconcilerMgr.prepareUiEventDispatch({
      sessionId,
      scopedNodeId: msg.scopedNodeId,
      rendererInstanceId: msg.rendererInstanceId,
      mountedGeneration: msg.mountedGeneration,
      eventName,
      eventId,
      payload,
      clientDedupKey: extra.clientDedupKey,
    });
    if (!prep.valid) {
      eventExecutionLog.push({
        sessionId,
        eventId,
        rejectedAtReconciler: true,
        rejectionCode: prep.rejectionCode,
      });
      return { valid: false, rejectionCode: prep.rejectionCode };
    }

    const plan = prep.dispatchPlans[0];
    if (extra.isImeEnd) {
      arbiter.endComposition({
        scopedNodeId: msg.scopedNodeId,
        rendererInstanceId: msg.rendererInstanceId,
        committedText: String(payload ?? ''),
        dispatchSeq: plan.dispatchSeq,
        currentRuntimeRevision: arbiter.causalRuntimeRevisionWatermark,
        selectionStart: msg.selectionStart,
        selectionEnd: msg.selectionEnd,
      });
    } else if (extra.isPointerStart) {
      arbiter.beginPointerDrag({
        scopedNodeId: msg.scopedNodeId,
        rendererInstanceId: msg.rendererInstanceId,
        mountedGeneration: msg.mountedGeneration,
        pointerId: extra.pointerId,
        propName: 'value',
        value: payload,
        dispatchSeq: plan.dispatchSeq,
        currentRuntimeRevision: arbiter.causalRuntimeRevisionWatermark,
      });
    } else if (extra.isPointerMove) {
      arbiter.updatePointerDrag({
        scopedNodeId: msg.scopedNodeId,
        rendererInstanceId: msg.rendererInstanceId,
        pointerId: extra.pointerId,
        propName: 'value',
        value: payload,
        dispatchSeq: plan.dispatchSeq,
        currentRuntimeRevision: arbiter.causalRuntimeRevisionWatermark,
      });
    } else if (propName) {
      arbiter.recordTransientUserInput({
        scopedNodeId: msg.scopedNodeId,
        rendererInstanceId: msg.rendererInstanceId,
        mountedGeneration: msg.mountedGeneration,
        propName,
        value: payload,
        dispatchSeq: plan.dispatchSeq,
        currentRuntimeRevision: arbiter.causalRuntimeRevisionWatermark,
        selectionStart: msg.selectionStart,
        selectionEnd: msg.selectionEnd,
      });
    }

    const sourceGen = reconcilerMgr.currentWorkerGeneration;
    const p = (async () => {
      const receipt = await runtimeHost.dispatchEvent({
        sessionId,
        eventId: plan.eventId,
        deliveryMode: plan.deliveryMode,
        payload: plan.payload,
      });
      eventExecutionLog.push({
        sessionId,
        eventId: plan.eventId,
        status: receipt.status,
        runtimeRevision: receipt.runtimeRevision,
      });
      const patchBatch = reconcilerMgr.completeUiEventDispatch({
        sessionId,
        localDispatchSeq: plan.dispatchSeq,
        receipt,
        sourceWorkerGeneration: sourceGen,
      });
      if (patchBatch) {
        const applier = patchAppliersBySession.get(sessionId);
        if (applier) {
          applier.applyUiPatchBatch(patchBatch);
        }
      }
      return { valid: true, receipt, patchBatch };
    })();

    pendingEventsPromises.add(p);
    try {
      return await p;
    } finally {
      pendingEventsPromises.delete(p);
    }
  };

  if (msg.kind === 'IME_END') {
    if (!msg.eventId) return { ok: true };
    return dispatchRuntimeEvent('onChange', msg.eventId, msg.committedText, 'value', {
      isImeEnd: true,
    });
  }

  if (msg.kind === 'POINTER_DRAG_START') {
    pointerCaptureObservations.push({
      phase: 'start',
      pointerId: msg.pointerId,
      hasNativePointerCapture: msg.hasNativePointerCapture,
      value: msg.value,
    });
    if (!msg.eventId) return { ok: true };
    return dispatchRuntimeEvent('onChange', msg.eventId, msg.value, 'value', {
      isPointerStart: true,
      pointerId: msg.pointerId,
    });
  }

  if (msg.kind === 'POINTER_DRAG_MOVE') {
    pointerCaptureObservations.push({
      phase: 'move',
      pointerId: msg.pointerId,
      hasNativePointerCapture: msg.hasNativePointerCapture,
      value: msg.value,
    });
    if (!msg.eventId) return { ok: true };
    return dispatchRuntimeEvent('onChange', msg.eventId, msg.value, 'value', {
      isPointerMove: true,
      pointerId: msg.pointerId,
    });
  }

  if (msg.kind === 'POINTER_DRAG_END') {
    arbiter.endPointerDrag({
      scopedNodeId: msg.scopedNodeId,
      rendererInstanceId: msg.rendererInstanceId,
      pointerId: msg.pointerId,
    });
    pointerCaptureObservations.push({
      phase: 'end',
      pointerId: msg.pointerId,
    });
    return { ok: true };
  }

  if (msg.kind === 'UI_EVENT') {
    return dispatchRuntimeEvent(
      msg.eventName,
      msg.eventId,
      msg.payload,
      msg.propName,
      { clientDedupKey: msg.clientDedupKey },
    );
  }

  return null;
}

function syncReactiveTurnFromRecord(turnRecord, markdownBySlot = {}) {
  const mappedBlocks = turnRecord.blocks.map((b) => ({
    ...b,
    markdownText: markdownBySlot[b.blockOrdinal] ?? '',
  }));
  const existingIdx = appState.turns.findIndex(
    (t) => t.logicalMessageId === turnRecord.logicalMessageId,
  );
  if (existingIdx >= 0) {
    const cur = appState.turns[existingIdx];
    cur.phase = turnRecord.phase;
    cur.persistedServerMessageId = turnRecord.persistedServerMessageId;
    cur.blocks.splice(0, cur.blocks.length, ...mappedBlocks);
  } else {
    appState.turns.push({
      conversationId: turnRecord.conversationId,
      logicalMessageId: turnRecord.logicalMessageId,
      ephemeralStreamId: turnRecord.ephemeralStreamId,
      persistedServerMessageId: turnRecord.persistedServerMessageId,
      primaryRuntimeSessionId: turnRecord.primaryRuntimeSessionId,
      phase: turnRecord.phase,
      blocks: mappedBlocks,
    });
  }
}

async function bootPhase04BrowserHarness(quotasOverride = {}) {
  if (runtimeHost) {
    await runtimeHost.dispose();
  }
  appState.turns.splice(0, appState.turns.length);
  await nextTick();
  patchAppliersBySession.clear();
  draftIntentsLogBySession.clear();
  eventExecutionLog.length = 0;
  pointerCaptureObservations.length = 0;
  vueLifecycleTelemetry.turnMounts = 0;
  vueLifecycleTelemetry.turnUnmounts = 0;
  vueLifecycleTelemetry.blockMounts = 0;
  vueLifecycleTelemetry.blockUnmounts = 0;
  vueLifecycleTelemetry.blockInstanceUidByComponentId = {};
  vueLifecycleTelemetry.turnInstanceUidByLogicalId = {};

  reconcilerMgr = new ReconcilerSessionManager();
  runtimeHost = new BrowserRuntimeHost({
    wasmUrl: '/dist/runtime/emscripten-module.wasm',
    quotas: {
      hostWatchdogTimeoutMs: 400,
      ...quotasOverride,
    },
    transportFactory: () =>
      new BrowserDedicatedWorkerTransport('/dist/runtime/runtime.worker.js'),
    hostCallbacks: {
      onCommerceDraftIntentCommitted: (intents) => {
        for (const di of intents) {
          const arr = draftIntentsLogBySession.get(di.messageId) ?? [];
          arr.push(di);
          draftIntentsLogBySession.set(di.messageId, arr);
        }
      },
    },
  });

  await runtimeHost.ensureReady();
  const obs = await runtimeHost.queryObservability();
  document.getElementById('host-status-badge').textContent =
    `READY · ${obs.engineIdentity.engineFamily} ${obs.engineIdentity.engineVersion}`;
  return obs.engineIdentity;
}

window.__iuiPhase04Harness = {
  boot: bootPhase04BrowserHarness,

  async resetAll(quotasOverride = {}) {
    return bootPhase04BrowserHarness(quotasOverride);
  },

  async createStreamingTurnSession({
    sessionId,
    conversationId = 'conv-b',
    messageId,
    tenantId = 'tenant-campus',
    ephemeralStreamId,
    ephemeralBlockId,
    catalogItems = [],
    maxNodesPerTree,
  }) {
    const streamId = ephemeralStreamId ?? `stream-${sessionId}`;
    const blkId = ephemeralBlockId ?? `blk-iui-drf_${sessionId}`;

    await runtimeHost.createSession({
      sessionId,
      conversationId,
      messageId,
      tenantId,
      instanceId: 'doc',
      catalogItems,
    });

    const created = reconcilerMgr.createSession({
      sessionId,
      conversationId,
      messageId,
      tenantId,
      instanceId: 'doc',
      ephemeralStreamId: streamId,
      maxNodesPerTree,
      initialBlocks: [{ rawBlockId: blkId, kind: 'intelligent_ui', runtimeSessionId: sessionId }],
    });

    const applier = new NativeDomSessionPatchApplier(
      sessionId,
      created.stateIdentity,
      handleAdapterAction,
    );
    patchAppliersBySession.set(sessionId, applier);

    syncReactiveTurnFromRecord(created.turnRecord);
    await nextTick();
    return created;
  },

  async compileMdxOnServer({
    sessionId,
    conversationId = 'conv-b',
    messageId,
    tenantId = 'tenant-campus',
    mdxChunks,
    mdxSource,
    finalizeStream = true,
  }) {
    const resp = await fetch('/api/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        conversationId,
        messageId,
        tenantId,
        mdxChunks,
        mdxSource,
        finalizeStream,
      }),
    });
    const data = await resp.json();
    if (!data.ok) throw new Error(data.error || 'Compile failed');
    return data;
  },

  async applyRuntimeEnvelope(sessionId, envelope) {
    const out = await runtimeHost.applyPatchEnvelope(sessionId, envelope);
    const rec = reconcilerMgr.reconcileRuntimeOutput(out);
    if (!rec.accepted) {
      return { accepted: false, diagnostic: rec.diagnostic, output: out };
    }
    const applier = patchAppliersBySession.get(sessionId);
    const domApply = applier.applyUiPatchBatch(rec.batch);
    return {
      accepted: true,
      output: out,
      batch: rec.batch,
      domApply,
    };
  },

  async injectDirectEvaluationOutput(output, sourceWorkerGeneration) {
    const rec = reconcilerMgr.reconcileRuntimeOutput(
      output,
      sourceWorkerGeneration ?? reconcilerMgr.currentWorkerGeneration,
    );
    if (!rec.accepted) {
      return { accepted: false, diagnostic: rec.diagnostic };
    }
    const applier = patchAppliersBySession.get(output.sessionId);
    const domApply = applier ? applier.applyUiPatchBatch(rec.batch) : null;
    return { accepted: true, batch: rec.batch, domApply };
  },

  applyDirectUiPatchBatch(targetSessionId, rawBatch) {
    const applier = patchAppliersBySession.get(targetSessionId);
    if (!applier) throw new Error(`Unknown applier ${targetSessionId}`);
    const res = applier.applyUiPatchBatch(rawBatch);
    if (res.status === 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT') {
      const snapBatch = reconcilerMgr.createFullSnapshotRecoveryBatch(targetSessionId);
      const healRes = applier.applyUiPatchBatch(snapBatch);
      return { initialReceipt: res, healedWithSnapshot: true, healReceipt: healRes, snapBatch };
    }
    return { initialReceipt: res, healedWithSnapshot: false };
  },

  async promoteStreamTurnToPersisted({
    sessionId,
    streamId,
    persistedMessageId,
    persistedBlockId = 'art-1',
  }) {
    const updated = reconcilerMgr.messageCoordinator.promoteStreamTurnToPersisted({
      messageOrStreamId: streamId ?? sessionId,
      persistedServerMessageId: persistedMessageId,
      persistedBlocks: [
        { rawBlockId: persistedBlockId, kind: 'intelligent_ui', runtimeSessionId: sessionId },
      ],
    });
    syncReactiveTurnFromRecord(updated);
    await nextTick();
    return updated;
  },

  async simulateDelayedOrDuplicateUiEvent(candidate) {
    return handleAdapterAction({
      kind: 'UI_EVENT',
      ...candidate,
    });
  },

  async simulateWorkerCrashAndRecover(wedgeMs = 1200) {
    const disaster = await runtimeHost.simulateWedgedWorkerAndRecover(wedgeMs);
    const recov = reconcilerMgr.handleWorkerRestarted('WORKER_RESTART_IN_MEMORY_DOM');
    // Re-sync post-recovery runtime evaluation for each live restored session without remounting DOM!
    for (const sid of disaster.restoredSessionIds) {
      const ckpt = await runtimeHost.exportCheckpoint(sid);
      // Checkpoint restoration already evaluated healthy nodes inside Worker
      if (ckpt) {
        reconcilerMgr.markCheckpointMirrored(sid, true);
      }
    }
    return { disaster, reconcilerRecovery: recov };
  },

  async disposeTurnSession(sessionId) {
    const d = reconcilerMgr.disposeSession(sessionId);
    const applier = patchAppliersBySession.get(sessionId);
    if (applier && d.disposedBatch) {
      applier.applyUiPatchBatch(d.disposedBatch);
    }
    patchAppliersBySession.delete(sessionId);
    const idx = appState.turns.findIndex((t) => t.primaryRuntimeSessionId === sessionId);
    if (idx >= 0) {
      appState.turns.splice(idx, 1);
    }
    await runtimeHost.disposeSession(sessionId);
    await nextTick();
    return {
      reconcilerMetrics: reconcilerMgr.getLifecycleResourceMetrics(),
      workerObs: await runtimeHost.queryObservability(),
    };
  },

  async flushInFlightEvents() {
    await Promise.all([...pendingEventsPromises]);
    await nextTick();
  },

  inspectNodeByKey(sessionId, localKey, parentKeyFilter = null) {
    const applier = patchAppliersBySession.get(sessionId);
    if (!applier) return null;
    for (const rec of applier.nodeRecordByScopedId.values()) {
      const keyMatches = rec.localKey && String(rec.localKey.value) === String(localKey);
      const parentMatches = !parentKeyFilter || rec.scopedNodeId.includes(parentKeyFilter);
      if (keyMatches && parentMatches) {
        const ctrl = rec.controlEl;
        return {
          scopedNodeId: rec.scopedNodeId,
          rendererInstanceId: rec.rendererInstanceId,
          mountedGeneration: rec.mountedGeneration,
          componentType: rec.componentType,
          domObjectToken: getDomObjectIdentityToken(rec.el),
          controlDomObjectToken: getDomObjectIdentityToken(ctrl),
          isFocused: Boolean(ctrl && document.activeElement === ctrl),
          selectionStart: ctrl instanceof HTMLInputElement && ctrl.type === 'text' ? ctrl.selectionStart : null,
          selectionEnd: ctrl instanceof HTMLInputElement && ctrl.type === 'text' ? ctrl.selectionEnd : null,
          controlValue:
            ctrl instanceof HTMLInputElement
              ? ctrl.type === 'checkbox'
                ? ctrl.checked
                : ctrl.value
              : ctrl instanceof HTMLSelectElement
                ? ctrl.value
                : null,
          textContent: rec.el.textContent,
          scrollTop: rec.el.scrollTop,
          props: { ...rec.props },
          events: { ...rec.events },
        };
      }
    }
    return null;
  },

  getSessionTelemetry(sessionId) {
    const applier = patchAppliersBySession.get(sessionId);
    const turn = reconcilerMgr?.messageCoordinator.resolveTurn(sessionId) ?? null;
    let aliveDisposedDomNodesInDocument = 0;
    if (applier) {
      for (const wr of applier.disposedDomWeakRefs) {
        const deref = wr.deref();
        if (deref && deref.isConnected) {
          aliveDisposedDomNodesInDocument += 1;
        }
      }
    }
    return {
      vueLifecycle: { ...vueLifecycleTelemetry },
      applierStats: applier ? { ...applier.stats } : null,
      currentPatchRevision: applier ? applier.currentRevision : 0,
      reconcilerMetrics: reconcilerMgr ? reconcilerMgr.getLifecycleResourceMetrics() : null,
      workerGeneration: reconcilerMgr ? reconcilerMgr.currentWorkerGeneration : 0,
      turnIdentity: turn,
      eventExecutionLog: [...eventExecutionLog],
      pointerCaptureObservations: [...pointerCaptureObservations],
      draftIntents: draftIntentsLogBySession.get(`msg-${sessionId}`) ?? [],
      connectedDisposedDomCount: aliveDisposedDomNodesInDocument,
      longTasksOver50Ms: longTaskRecords.filter((t) => t.durationMs > 50),
      allLongTasks: [...longTaskRecords],
    };
  },

  resetLongTaskMonitor() {
    longTaskRecords.length = 0;
  },
};

await bootPhase04BrowserHarness();
