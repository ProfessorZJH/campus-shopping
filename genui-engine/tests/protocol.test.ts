import { describe, expect, it } from 'vitest';
import {
  buildSemanticStateKey,
  checkProtocolCompatibility,
  computeContentHash,
  createRuntimeError,
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  diffTrees,
  isProtocolVersionCompatible,
  isSameMessage,
  isSameStateIdentity,
  isolateKeyOf,
  LEGACY_PHASE00_PROTOCOL_TAG,
  parseProtocolVersion,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  validateEventDispatch,
  validateProgramUpdate,
  validateRenderInstruction,
  validateRenderTree,
  validateResponseSource,
  validateRuntimeError,
  type VNode,
} from '../protocol/index.ts';

describe('Phase 01 Protocol Conformance', () => {
  it('parses and negotiates ProtocolVersion evolution rules cleanly', () => {
    const parsed = parseProtocolVersion('genui-proto/1.2.3');
    expect(parsed).toEqual({
      namespace: 'genui-proto',
      major: 1,
      minor: 2,
      patch: 3,
      tag: 'genui-proto/1.2.3',
    });
    expect(parseProtocolVersion('v1.0.0')).toBeNull();
    expect(checkProtocolCompatibility('genui-proto/1.0.0', CURRENT_PROTOCOL_VERSION).level).toBe('exact');
    expect(checkProtocolCompatibility('genui-proto/1.0.9', CURRENT_PROTOCOL_VERSION).level).toBe('patch_compatible');

    const receiverMinor2 = parseProtocolVersion('genui-proto/1.2.0')!;
    expect(checkProtocolCompatibility('genui-proto/1.0.0', receiverMinor2).level).toBe('minor_compatible');
    expect(isProtocolVersionCompatible('genui-proto/1.1.0', CURRENT_PROTOCOL_VERSION)).toBe(false);
    expect(isProtocolVersionCompatible('genui-proto/1.1.0', CURRENT_PROTOCOL_VERSION, { allowFutureMinor: true })).toBe(true);
    expect(checkProtocolCompatibility('genui-proto/2.0.0', CURRENT_PROTOCOL_VERSION).level).toBe('major_mismatch');
    expect(checkProtocolCompatibility(LEGACY_PHASE00_PROTOCOL_TAG, CURRENT_PROTOCOL_VERSION).compatible).toBe(false);
  });

  it('enforces StateIdentity isolation across tenant, conversation, message, and instance', () => {
    const a1 = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1' });
    const a2 = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-2' });
    const b1 = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-2', instanceId: 'inst-1' });
    const t1 = createStateIdentity({ tenantId: 'school-a', conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1' });

    expect(isSameStateIdentity(a1, a1)).toBe(true);
    expect(isSameStateIdentity(a1, a2)).toBe(false);
    expect(isSameMessage(a1, a2)).toBe(true);
    expect(isSameMessage(a1, b1)).toBe(false);
    expect(isolateKeyOf(a1)).not.toBe(isolateKeyOf(a2));
    expect(isolateKeyOf(a1)).not.toBe(isolateKeyOf(b1));
    expect(isolateKeyOf(a1)).not.toBe(isolateKeyOf(t1));

    // Regression: missing tenantId (undefined) vs literal tenantId="default"
    const tenantMissing = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1' });
    const tenantDefault = createStateIdentity({ tenantId: 'default', conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1' });
    expect(isSameStateIdentity(tenantMissing, tenantDefault)).toBe(false);
    expect(isSameMessage(tenantMissing, tenantDefault)).toBe(false);
    expect(isolateKeyOf(tenantMissing)).not.toBe(isolateKeyOf(tenantDefault));

    // Regression: different stateNamespace yields distinct equality & isolate key
    const nsA = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1', stateNamespace: 'ns-a' });
    const nsB = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1', stateNamespace: 'ns-b' });
    expect(isSameStateIdentity(nsA, nsB)).toBe(false);
    expect(isolateKeyOf(nsA)).not.toBe(isolateKeyOf(nsB));

    // Unambiguous structured encoding resists delimiter injection (|, :, ")
    const injA = createStateIdentity({ conversationId: 'a', messageId: 'b', instanceId: 'c', stateNamespace: 'x|y' });
    const injB = createStateIdentity({ conversationId: 'a', messageId: 'b', instanceId: 'c', stateNamespace: '["x","y"]' });
    expect(isolateKeyOf(injA)).not.toBe(isolateKeyOf(injB));
    expect(isSameStateIdentity(injA, injB)).toBe(false);

    // Equality & isolateKeyOf semantics remain strictly identical
    const a1Clone = createStateIdentity({ conversationId: 'conv-1', messageId: 'msg-1', instanceId: 'inst-1' });
    expect(isSameStateIdentity(a1, a1Clone)).toBe(true);
    expect(isolateKeyOf(a1)).toBe(isolateKeyOf(a1Clone));

    expect(buildSemanticStateKey('budget')).toBe('var:budget');
    expect(buildSemanticStateKey('budget', 1)).toBe('var:budget#1');
    expect(() => createStateIdentity({ conversationId: '../evil', messageId: 'msg-1' })).toThrow(/INVALID_STATE_IDENTITY/);
  });

  it('validates ResponseSource, ProgramUpdate, EventDispatch, RenderInstruction, and RuntimeError envelopes', () => {
    const identity = createStateIdentity({ conversationId: 'c1', messageId: 'm1', instanceId: 'i1' });

    const src = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 's1',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: '## Hello\n\nPlain text.',
      completed: true,
    };
    expect(validateResponseSource(src).ok).toBe(true);
    expect(validateResponseSource({ ...src, protocolVersion: 'genui-proto/2.0.0' }).ok).toBe(false);
    expect(validateResponseSource({ ...src, format: 'html/1.0' }).ok).toBe(false);
    expect(validateResponseSource({ ...src, content: 'x'.repeat(PROTOCOL_LIMITS.maxSourceBytes + 1) }).ok).toBe(false);

    const code = 'function __program(){return null;}';
    const prog = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      sourceRevision: 1,
      format: RESPONSE_FORMAT_VERSION,
      completed: true,
      code,
      codeHash: computeContentHash(code),
      stats: { compiledBlocks: 1, cachedBlocks: 0, recompiledBlocks: 1, autoClosedTags: 0, compileMs: 1, sourceBytes: 10, localComponents: [], declaredStateKeys: [] },
      warnings: [],
      asyncResources: [],
    };
    expect(validateProgramUpdate(prog).ok).toBe(true);
    const tampered = validateProgramUpdate({ ...prog, code: code + '//tampered' });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe('VERSION_CONTENT_CONFLICT');

    const evt = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: 'v1:blk-0:Button:0:onClick',
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload: { step: 1 },
    };
    expect(validateEventDispatch(evt).ok).toBe(true);
    expect(validateEventDispatch({ ...evt, eventSequence: 0 }).ok).toBe(false);
    expect(validateEventDispatch({ ...evt, payload: { bad: 'javascript:alert(1)' } }).ok).toBe(false);

    const tree: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [{ id: 'c1', component: 'Text', props: { text: 'ok' } }],
    };
    const inst = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      renderSequence: 1,
      tree,
      activeEventIds: [],
      patches: [{ op: 'REPLACE_ROOT', node: tree }],
      reconcileStats: { totalNodes: 2, reusedNodes: 0, patchedNodes: 0, insertedNodes: 2, removedNodes: 0 },
      executionMs: 0.4,
      stateKeys: [],
      warnings: [],
    };
    expect(validateRenderInstruction(inst).ok).toBe(true);
    expect(validateRenderInstruction({ ...inst, protocolVersion: 'genui-proto/9.0.0' }).ok).toBe(false);

    const err = createRuntimeError({
      identity,
      errorCode: 'EXECUTION_TIMEOUT',
      message: 'Interrupted after 150ms',
    });
    expect(err.severity).toBe('fatal_message');
    expect(err.category).toBe('runtime');
    expect(validateRuntimeError(err).ok).toBe(true);
  });

  it('rejects disallowed components, forbidden props, unsafe URLs, and deep trees', () => {
    expect(validateRenderTree({ id: 'x', component: 'script', props: {} }).ok).toBe(false);
    expect(validateRenderTree({ id: 'x', component: 'Text', props: { innerHTML: '<b>hi</b>' } }).ok).toBe(false);
    expect(validateRenderTree({ id: 'x', component: 'Text', props: { text: 'ok', style: 'color:red' } }).ok).toBe(false);
    expect(validateRenderTree({ id: 'x', component: 'Text', props: { text: 'data:text/html,<script>1</script>' } }).ok).toBe(false);
    expect(validateRenderTree({ id: 'x', component: 'Text', props: { text: 'ok', onClick: 'evil' } }).ok).toBe(false);

    let deep: VNode = { id: 'leaf', component: 'Text', props: { text: 'end' } };
    for (let i = 0; i < PROTOCOL_LIMITS.maxDepth + 2; i++) {
      deep = { id: `n-${i}`, component: 'Stack', props: {}, children: [deep] };
    }
    const res = validateRenderTree(deep);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('MAX_DEPTH_EXCEEDED');
  });

  it('computes minimal PatchOp diffs in reconciler', () => {
    const prev: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [
        { id: 'a', component: 'Text', props: { text: 'A' } },
        { id: 'b', component: 'Text', props: { text: 'B' } },
      ],
    };
    const next: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [
        { id: 'b', component: 'Text', props: { text: 'B-updated' } },
        { id: 'a', component: 'Text', props: { text: 'A' } },
      ],
    };
    const { patches, stats } = diffTrees(prev, next);
    expect(stats.reusedNodes).toBe(2); // root + a
    expect(stats.patchedNodes).toBe(1); // b
    expect(patches.some((p) => p.op === 'UPDATE_PROPS' && p.nodeId === 'b')).toBe(true);
    expect(patches.some((p) => p.op === 'REORDER_CHILDREN')).toBe(true);
  });
});
