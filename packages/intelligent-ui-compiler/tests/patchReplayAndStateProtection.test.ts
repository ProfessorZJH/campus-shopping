import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BlockPatchConsumer,
  PatchConsumerError,
  createCompilerSession,
  verifyPureEs2022Syntax,
  type BlockPatchEnvelope,
} from '../src/index.js';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020.js');
const addFormats = require('ajv-formats');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..', '..');

const envelopeSchema = JSON.parse(
  fs.readFileSync(path.join(pkgRoot, 'schemas', 'block-patch-envelope.schema.json'), 'utf8'),
);
const manifestSchema = JSON.parse(
  fs.readFileSync(path.join(pkgRoot, 'schemas', 'program-manifest.schema.json'), 'utf8'),
);

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validateEnvelope = ajv.compile(envelopeSchema);
const validateManifest = ajv.compile(manifestSchema);

const enc = new TextEncoder();

describe('BlockPatchEnvelope Protocol, Consumer Replay & User-State Protection (Sections 12, 15, 16, 17)', () => {
  it('preserves first Slider identity, live client state marker, and single state init across 100 trailing text chunks + 2nd UI Block', () => {
    const session = createCompilerSession({
      sessionId: 'sess_slider_guard',
      messageId: 'msg_slider_guard',
      conversationId: 'conv_slider_guard',
    });
    const consumer = new BlockPatchConsumer({
      expectedSessionId: 'sess_slider_guard',
      expectedMessageId: 'msg_slider_guard',
    });

    const allEnvelopes: BlockPatchEnvelope[] = [];
    const pushAndReplay = (text: string): BlockPatchEnvelope | null => {
      const d = session.pushBytes(enc.encode(text));
      if (d.envelope) {
        assert.equal(
          validateEnvelope(d.envelope),
          true,
          `Envelope schema error: ${JSON.stringify(validateEnvelope.errors)}`,
        );
        allEnvelopes.push(d.envelope);
        consumer.applyEnvelope(d.envelope);
      }
      return d.envelope;
    };

    // 1. Emit Block 1 JS state + first Slider
    pushAndReplay(':::js\nconst budget = state(500);\n:::\n');
    const firstUiEnv = pushAndReplay(
      '<Card key="budget-card" title="预算调节"><Slider key="primary-slider" bind={budget} min={100} max={2000} /></Card>\n',
    );
    assert.notEqual(firstUiEnv, null);

    // Locate the first Slider nodeId and attach simulated client user-interaction state marker
    const midAst = consumer.exportCanonicalAst();
    const card1 = midAst.children.find((c) => c.type === 'JSXElement');
    assert.ok(card1 && card1.type === 'JSXElement');
    const slider1 = card1.children.find(
      (c) => c.type === 'JSXElement' && c.componentName === 'Slider',
    );
    assert.ok(slider1 && slider1.type === 'JSXElement');
    const slider1NodeId = slider1.identity.nodeId;

    const markerObj = { simulatedUserDraggedValue: 1350, interactionSeq: 1 };
    consumer.attachClientStateMarker(slider1NodeId, markerObj);

    const progAfterUi1 = consumer.exportProgramManifest();
    assert.equal(progAfterUi1.stateDeclarations.length, 1);
    const budgetStateId = progAfterUi1.stateDeclarations[0].stateDeclarationId;
    const ui1FragmentIds = new Set(progAfterUi1.fragments.map((f) => f.fragmentId));

    // 2. Push 100 unrelated Markdown text chunks
    for (let i = 0; i < 100; i += 1) {
      const env = pushAndReplay(`补充推荐说明第${i + 1}段，不影响上方已挂载滑块。`);
      if (env) {
        // Verify zero re-sending of budget state initializer or Block 1 historical fragments!
        assert.equal(env.programDelta.stateDeclarations.length, 0);
        for (const f of env.programDelta.commitFragments) {
          assert.equal(ui1FragmentIds.has(f.fragmentId), false);
        }
      }
    }

    // 3. Push 2nd independent UI Block (even reusing the same localKey "primary-slider" under a different parent!)
    pushAndReplay(
      '\n:::js\nconst quantity = state(2);\n:::\n<Card key="qty-card" title="件数"><Slider key="primary-slider" bind={quantity} min={1} max={10} /></Card>',
    );

    // 4. Finish
    const fin = session.finish('EOF_NORMAL');
    if (fin.envelope) {
      assert.equal(validateEnvelope(fin.envelope), true);
      allEnvelopes.push(fin.envelope);
      consumer.applyEnvelope(fin.envelope);
    }

    // 5. Verify all Section 16 invariants
    const stats = consumer.getNodeLifecycleStats(slider1NodeId);
    assert.deepEqual(stats, { exists: true, creationCount: 1, deletionCount: 0 });
    assert.strictEqual(consumer.getClientStateMarker(slider1NodeId), markerObj);
    assert.equal(consumer.getStateInitIntentCount(budgetStateId), 1);

    const serverAst = session.exportAstSnapshot();
    const clientAst = consumer.exportCanonicalAst();
    assert.deepEqual(clientAst, serverAst);

    const clientManifest = consumer.exportProgramManifest();
    assert.equal(
      validateManifest(clientManifest),
      true,
      `Manifest schema error: ${JSON.stringify(validateManifest.errors)}`,
    );
    for (const frag of clientManifest.fragments) {
      assert.equal(verifyPureEs2022Syntax(frag.code), true, `Invalid ES2022 fragment: ${frag.code}`);
    }

    // Duplicate patch delivery is idempotent
    const dupRes = consumer.applyEnvelope(allEnvelopes[1]);
    assert.equal(dupRes.status, 'DUPLICATE_IGNORED');

    session.dispose();
  });

  it('rejects sequence gaps, cross-session patches, cross-message patches, and incompatible protocol versions', () => {
    const s = createCompilerSession({ sessionId: 's_sec', messageId: 'm_sec_1' });
    const d1 = s.pushBytes(enc.encode('第一段\n'));
    const d2 = s.pushBytes(enc.encode('<Text>第二段</Text>'));
    assert.ok(d1.envelope && d2.envelope);

    // Sequence gap (applying seq=2 before seq=1) -> PATCH_SEQUENCE_GAP
    const cGap = new BlockPatchConsumer();
    assert.throws(
      () => cGap.applyEnvelope(d2.envelope!),
      (e: unknown) => e instanceof PatchConsumerError && e.code === 'PATCH_SEQUENCE_GAP',
    );

    // Cross-session rejection
    const cCrossSess = new BlockPatchConsumer({ expectedSessionId: 'other_session' });
    assert.throws(
      () => cCrossSess.applyEnvelope(d1.envelope!),
      (e: unknown) => e instanceof PatchConsumerError && e.code === 'PATCH_CROSS_SESSION_VIOLATION',
    );

    // Cross-message rejection
    const cCrossMsg = new BlockPatchConsumer({
      expectedSessionId: 's_sec',
      expectedMessageId: 'other_msg',
    });
    assert.throws(
      () => cCrossMsg.applyEnvelope(d1.envelope!),
      (e: unknown) => e instanceof PatchConsumerError && e.code === 'PATCH_CROSS_MESSAGE_VIOLATION',
    );

    // Incompatible version rejection
    const badVer = { ...d1.envelope!, protocolVersion: 'iui-patch/9.9' } as unknown as BlockPatchEnvelope;
    const cVer = new BlockPatchConsumer();
    assert.throws(
      () => cVer.applyEnvelope(badVer),
      (e: unknown) => e instanceof PatchConsumerError && e.code === 'PATCH_INCOMPATIBLE_VERSION',
    );

    s.dispose();
  });

  it('emits early resourcePrefetchDelta before stream completion and enforces strict First-Frame candidate rules', () => {
    // 1. Empty shell `<Card></Card>` must NOT trigger FIRST_VISIBLE_CONTENT_CANDIDATE
    const sEmpty = createCompilerSession({ sessionId: 's_ff_empty', messageId: 'm_ff_empty' });
    sEmpty.pushBytes(enc.encode('<Card></Card>'));
    sEmpty.finish('EOF_NORMAL');
    const mEmpty = sEmpty.getMetrics().firstFrameMilestones;
    assert.equal(mEmpty.FIRST_PARSEABLE_NODE.reached, true);
    assert.equal(mEmpty.FIRST_PREVIEWABLE_STRUCTURE.reached, true);
    assert.equal(mEmpty.FIRST_VISIBLE_CONTENT_CANDIDATE.reached, false);
    assert.equal(mEmpty.FIRST_INTERACTIVE_PROGRAM_READY.reached, false);
    assert.equal(mEmpty.FIRST_BROWSER_PAINT.reached, false);
    assert.equal(mEmpty.FIRST_SUCCESSFUL_USER_INTERACTION.reached, false);
    sEmpty.dispose();

    // 2. Resource declaration emits resourcePrefetchDelta immediately upon :::js block close while UI is still streaming
    const sRes = createCompilerSession({ sessionId: 's_res_early', messageId: 'm_res_early' });
    const dPartial = sRes.pushBytes(
      enc.encode(':::js\nconst items = resource("catalog.snapshot", { keyword: "耳机"'),
    );
    assert.equal(dPartial.envelope?.resourcePrefetchDelta.length ?? 0, 0);

    const dClosedJs = sRes.pushBytes(enc.encode(' });\n:::\n'));
    assert.equal(dClosedJs.envelope?.resourcePrefetchDelta.length, 1);
    assert.equal(dClosedJs.envelope?.resourcePrefetchDelta[0].kind, 'catalog.snapshot');
    assert.equal(dClosedJs.envelope?.resourcePrefetchDelta[0].readyForPrefetch, true);

    // Subsequent chunks must NOT re-emit duplicate resourcePrefetchDelta
    const dUi = sRes.pushBytes(enc.encode('<ResourceView resource={items} fallbackText="加载中" />'));
    assert.equal(dUi.envelope?.resourcePrefetchDelta.length ?? 0, 0);
    const fin = sRes.finish('EOF_NORMAL');
    assert.equal(fin.envelope?.resourcePrefetchDelta.length ?? 0, 0);
    sRes.dispose();
  });
});
