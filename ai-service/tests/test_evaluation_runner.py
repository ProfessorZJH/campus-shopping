import copy
import hashlib
import json
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from app.retrieval import KnowledgeStore, Provider
from evaluation.dataset import load, digest, validate, read_jsonl, write_jsonl
from evaluation.provenance import (Recorder, RecordedProvider, RecordedClient, preflight, settings_for, transport_scope)
from evaluation.resources import OwnedIndex, collection_name
from evaluation.reports import new_run, recompute
from evaluation.runner import run
from evaluation.stubs import FakeEmbedding, FakeMilvus
from evaluation.cli import main
from evaluation.comparisons import paired
from app.milvus_rest import MilvusRestClient


def test_repeat_and_recompute_are_deterministic_and_legacy_immutable(tmp_path):
    data = load()
    paths = [new_run(tmp_path / str(i)) for i in range(2)]
    for p in paths:
        result = run(data, p, split='smoke')
        assert result['exitCode'] == 0 and result['boundaryViolations'] == []
        assert result['status'] == 'PARTIAL'  # DRAFT仍非正式业务效果通过。
        rows = [json.loads(l) for l in (p / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
        spec_row = next(r for r in rows if r['caseId'] == 'case-041' and r['experiment'] == 'R-RULE')
        assert {r['skuId'] for r in spec_row['result']['recommendations']} == {'s000-0', 's040-0', 's160-0'}
        assert spec_row['scores']['constraint.attributes']['value'] == 1
        assert spec_row['scores']['recommendationCoverage']['value'] == 1
        before = json.loads((p / 'metrics.json').read_text(encoding='utf-8'))
        assert recompute(p) == before
    def normalized(path):
        rows = [json.loads(l) for l in (path / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
        for r in rows:
            r.pop('latencyMs')
            r.get('result', {}).pop('latencyMs', None)
        return rows
    assert normalized(paths[0]) == normalized(paths[1])
    old = Path(__file__).resolve().parents[2] / 'docs/testing/evidence/ai-retrieval-evaluation.json'
    prior = old.read_bytes()
    assert main(['--output-dir', str(tmp_path / 'legacy')]) == 0
    assert old.read_bytes() == prior
    assert main(['--dataset', 'campus-shopping-v1', '--formal']) == 2
    assert main(['--dataset', 'campus-shopping-v1', '--split', 'smoke', '--experiments', 'E4', '--output-dir', str(tmp_path / 'bad')]) == 2


@pytest.fixture
def accepted_test_data():
    """仅在测试内构造已评审数据；不改写仓库的 DRAFT 标注。"""
    data = load()
    for annotation in data['annotations']:
        annotation.update(reviewStatus='HUMAN_REVIEWED', reviewer='fixture-reviewer',
                          reviewedAt='2026-11-10T10:00:00Z', disputed=False)
    data['manifest']['reviewedNearDuplicates'] = data['validation']['nearDuplicateWarnings']
    data['manifest']['status'] = 'ACCEPTED'
    data['validation'] = validate(data, formal=True)
    data['datasetHash'] = digest(data['manifest'])
    return data


def test_formal_automatic_run_keeps_pending_human_review_partial(tmp_path, accepted_test_data):
    path = new_run(tmp_path / 'formal')
    manifest = run(accepted_test_data, path, split='smoke', experiments=('R-RULE',), release_strict=True)
    assert manifest['exitCode'] == 0
    assert manifest['humanReview'] == 'PENDING'
    assert manifest['status'] == 'PARTIAL'


def test_empty_claim_reviews_cannot_complete_or_promote_report(tmp_path, accepted_test_data):
    path = new_run(tmp_path / 'formal')
    run(accepted_test_data, path, split='smoke', experiments=('R-RULE',), release_strict=True)
    reviews = read_jsonl(path / 'review.jsonl')
    for review in reviews:
        review.update(reviewStatus='HUMAN_REVIEWED', reviewer='fixture-reviewer',
                      reviewedAt='2026-11-10T10:00:00Z', semanticLeak=False, assertions=[])
    write_jsonl(path / 'review.jsonl', reviews)
    recompute(path)
    manifest = json.loads((path / 'manifest.json').read_text(encoding='utf-8'))
    assert manifest['humanReview'] == 'PENDING'
    assert manifest['status'] == 'PARTIAL'


def test_duplicate_review_records_are_rejected(tmp_path, accepted_test_data):
    path = new_run(tmp_path / 'formal')
    run(accepted_test_data, path, split='smoke', experiments=('R-RULE',), release_strict=True)
    reviews = read_jsonl(path / 'review.jsonl')
    reviews.append(dict(reviews[0], semanticLeak=True))
    write_jsonl(path / 'review.jsonl', reviews)
    before = {name: (path / name).read_bytes() for name in ('manifest.json', 'metrics.json', 'cases.jsonl')}
    with pytest.raises(ValueError, match='duplicate review'):
        recompute(path)
    assert before == {name: (path / name).read_bytes() for name in before}


def test_report_tracks_actual_review_completion_and_reversion(tmp_path, accepted_test_data):
    path = new_run(tmp_path / 'formal')
    run(accepted_test_data, path, split='smoke', experiments=('R-RULE',), release_strict=True)
    reviews = read_jsonl(path / 'review.jsonl')
    for review in reviews:
        review.update(reviewStatus='HUMAN_REVIEWED', reviewer='fixture-reviewer',
                      reviewedAt='2026-11-10T10:00:00Z', semanticLeak=False,
                      assertions=[{'supported': True}])
    write_jsonl(path / 'review.jsonl', reviews)
    recompute(path)
    manifest = json.loads((path / 'manifest.json').read_text(encoding='utf-8'))
    assert manifest['humanReview'] == 'COMPLETE' and manifest['status'] == 'PASS'

    reviews[0]['reviewStatus'] = 'PENDING'
    write_jsonl(path / 'review.jsonl', reviews)
    recompute(path)
    manifest = json.loads((path / 'manifest.json').read_text(encoding='utf-8'))
    assert manifest['humanReview'] == 'PENDING' and manifest['status'] == 'PARTIAL'


def test_scorer_v2_report_cannot_be_silently_recomputed(tmp_path):
    path = new_run(tmp_path / 'historical')
    manifest_path = path / 'manifest.json'
    manifest_path.write_text('{"scorerVersion": "2"}\n', encoding='utf-8')
    original = manifest_path.read_bytes()
    with pytest.raises(ValueError, match='scorer version mismatch'):
        recompute(path)
    assert manifest_path.read_bytes() == original


def test_stub_cannot_claim_real_and_network_blocked(tmp_path):
    settings = settings_for('controlled', tmp_path / 'k.db', 'eval_test')
    recorder = Recorder('controlled', 2)
    with transport_scope(settings, recorder):
        p = Provider(settings)
        assert p.complete('ignored', {'question': '茶'}) == {'query': '茶'}
        p.embed(['茶'])
        with pytest.raises(httpx.TransportError):
            p.embed(['茶'])
        import socket
        with pytest.raises(OSError, match='blocked'):
            socket.create_connection(('example.org', 443))
    assert recorder.snapshot()['llm']['source'] == ['STUB']
    assert recorder.snapshot()['embedding']['failure'] == 1
    assert recorder.used == 2


def test_real_profile_copies_configured_llm_timeout(monkeypatch, tmp_path):
    monkeypatch.setenv('LLM_TIMEOUT_SECONDS', '7')
    settings = settings_for('real-llm', tmp_path / 'k.db', 'eval_test')
    assert settings.llm_timeout_seconds == 7
    monkeypatch.setenv('LLM_TIMEOUT_SECONDS', 'invalid')
    with pytest.raises(ValueError):
        settings_for('real-llm', tmp_path / 'k.db', 'eval_test')
    assert settings_for('local', tmp_path / 'local.db', 'eval_test').llm_timeout_seconds == 60
    assert settings_for('real-embedding', tmp_path / 'embedding.db', 'eval_test').llm_timeout_seconds == 60


def test_real_milvus_rest_endpoint_is_allowlisted_and_recorded(tmp_path, monkeypatch):
    settings = replace(
        settings_for('local', tmp_path / 'k.db', 'eval_test'),
        milvus_uri='https://milvus.example.test',
        milvus_token='test-only-token',
    )
    recorder = Recorder('real-milvus', 4)

    def handle_request(_transport, request):
        assert str(request.url).startswith(settings.milvus_uri + '/')
        return httpx.Response(200, json={'code': 0, 'data': {'has': False}})

    monkeypatch.setattr(httpx.HTTPTransport, 'handle_request', handle_request)
    with transport_scope(settings, recorder):
        client = RecordedClient(
            MilvusRestClient(settings.milvus_uri, settings.milvus_token), recorder, 'REAL'
        )
        assert client.has_collection(collection_name='eval_test') is False

    product_vector = recorder.snapshot()['productVector']
    assert product_vector['source'] == ['REAL']
    assert product_vector['attempts'] == 1
    assert product_vector['success'] == 1
    assert product_vector['failure'] == 0


def test_live_preflight_budget_failure_and_safe_errors(tmp_path, monkeypatch):
    settings = settings_for('local', tmp_path / 'k.db', 'eval_test')
    assert preflight('real-llm', settings, False, 5) == 'EXTERNAL_NOT_ENABLED'
    assert preflight('real-llm', settings, True, 5) == 'MISSING_PROVIDER_CONFIG'
    monkeypatch.setenv('LLM_BASE_URL', 'https://llm.example.test/v1')
    monkeypatch.setenv('LLM_API_KEY', 'secret-must-not-leak')
    monkeypatch.setenv('LLM_MODEL', 'test')
    data = load()
    path = new_run(tmp_path / 'budget')
    def failure(request):
        raise httpx.ConnectError('secret-must-not-leak full prompt exception')
    manifest = run(data, path, split='smoke', profile='real-llm', experiments=('R-LLM',), allow_external=True,
                   budget=2, handler=failure)
    assert manifest['exitCode'] == 1
    assert manifest['providerRequests'] == 2
    assert 'secret-must-not-leak' not in '\n'.join(p.read_text(encoding='utf-8') for p in path.iterdir())
    rows = [json.loads(l) for l in (path / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
    assert len(rows) == 36 and all(r['status'] == 'DEGRADED' for r in rows)


def test_owned_resources_cleanup_collision_and_tls(tmp_path):
    settings = settings_for('local', tmp_path / 'k.db', collection_name('a' * 64))
    settings = replace(settings, milvus_uri='https://milvus.example.test', milvus_token='stub',
                       embedding_url='https://embedding.example.test', embedding_key='stub', embedding_model='stub')
    fake = FakeMilvus()
    fake.collections['campus_products_v1'] = {'keep': {}}
    recorder = Recorder('controlled', 100)
    owned = OwnedIndex(settings, FakeEmbedding(), recorder, fake, 'STUB')
    index = owned.open([])
    assert index.search('茶饮')['mode'] == 'MILVUS'
    assert recorder.snapshot()['productVector']['source'] == ['STUB']
    owned.close()
    assert owned.cleanup == 'DELETED'
    assert fake.collections == {'campus_products_v1': {'keep': {}}}
    fake.collections[settings.product_collection] = {}
    collision = OwnedIndex(settings, FakeEmbedding(), recorder, fake, 'STUB')
    with pytest.raises(ValueError, match='collision'):
        collision.open([])
    collision.close()
    assert settings.product_collection in fake.collections
    with pytest.raises(ValueError, match='TLS'):
        replace(settings, milvus_uri='http://8.8.8.8:19530').validate()


def test_live_profile_with_successful_stub_is_still_incomplete(tmp_path, monkeypatch):
    from evaluation.provenance import controlled_response
    monkeypatch.setenv('LLM_BASE_URL', 'https://llm.example.test/v1')
    monkeypatch.setenv('LLM_API_KEY', 'private-test-only')
    monkeypatch.setenv('LLM_MODEL', 'test')
    path = new_run(tmp_path / 'claimed-real')
    result = run(load(), path, split='smoke', profile='real-llm', experiments=('R-LLM',),
                 allow_external=True, budget=100, handler=controlled_response)
    assert result['exitCode'] == 1
    rows = [json.loads(l) for l in (path / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
    assert all(r['status'] == 'DEGRADED' and r['provenance']['llm']['source'] == ['STUB'] for r in rows)


def test_controlled_llm_repeats_fixed_candidates_and_metadata(tmp_path):
    data = load()
    path = new_run(tmp_path / 'controlled')
    result = run(data, path, split='smoke', profile='controlled', experiments=('R-RULE', 'R-LLM'))
    assert result['exitCode'] == 0 and result['boundaryViolations'] == []
    rows = [json.loads(l) for l in (path / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
    for cid in data['splits']['smoke']:
        case_rows = [r for r in rows if r['caseId'] == cid]
        assert len(case_rows) == 4
        assert len({r.get('candidatesHash') for r in case_rows}) == 1
        assert all('REAL' not in r['provenance']['llm']['source'] for r in case_rows)
        if cid == 'case-041':
            assert all({i['skuId'] for i in r['result']['recommendations']} == {'s000-0', 's040-0', 's160-0'} for r in case_rows)
            assert all(r['scores']['constraint.attributes']['value'] == 1 for r in case_rows)
            assert all(r['scores']['recommendationCoverage']['value'] == 1 for r in case_rows)
    with pytest.raises(ValueError, match='incompatible'):
        paired([], [], 'x', metadata_left={'profile': 'local'}, metadata_right={'profile': 'controlled'})
    metadata = dict(datasetHash='x', split='dev', profile='controlled', adapter='python', configuration={})
    assert paired(rows, rows, 'requestSuccess', metadata_left=metadata, metadata_right=metadata)['meanDelta'] == 0


def test_java_import_is_offline_and_preserves_execution_metadata(tmp_path, monkeypatch):
    import evaluation.runner as runner
    data = load()
    original_settings = runner.settings_for
    def offline_settings(profile, *args):
        assert profile == 'local'
        return original_settings(profile, *args)
    def no_store(*args, **kwargs):
        pytest.fail('importing results must not initialize retrieval or call providers')
    monkeypatch.setattr(runner, 'settings_for', offline_settings)
    monkeypatch.setattr(runner, 'KnowledgeStore', no_store)
    monkeypatch.setenv('LLM_BASE_URL', 'not-a-valid-provider-url')
    rows = [dict(caseId=cid, experiment='P-L', status='EXECUTED', stages={}, result={}, latencyMs=None,
                 provenance={'javaMysql': dict(source=['REAL'], attempts=1, success=1, failure=0)})
            for cid in data['splits']['smoke']]
    metadata = dict(resources=[dict(collection='eval_unit_fixture', cleanup='DELETED')],
                    actualModels={'productEmbedding': dict(model='stub', dimension=3)})
    output = new_run(tmp_path / 'import')
    manifest = run(data, output, split='smoke', profile='controlled', adapter='java-mysql',
                   experiments=('P-L',), java_rows=rows, java_metadata=metadata)
    assert manifest['exitCode'] == 0 and manifest['importedExecution']
    assert manifest['warmup'] == 0 and manifest['providerRequests'] == 0
    assert manifest['resources'] == metadata['resources']
    assert manifest['actualModels'] == metadata['actualModels']
    assert manifest['actualComponents']['javaMysql']['success'] == 12
    saved = [json.loads(line) for line in (output / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
    assert len(saved) == 12 and all(r['latencyMs'] is None for r in saved)


def test_cli_dev_results_are_reproducible_across_process_hash_seeds(tmp_path):
    import os
    import subprocess
    import sys
    script = Path(__file__).resolve().parents[1] / 'evaluate.py'
    results = []
    for seed in ('1', '2'):
        output = tmp_path / seed
        completed = subprocess.run([sys.executable, str(script), '--dataset', 'campus-shopping-v1', '--split', 'dev',
                        '--experiments', 'K-B,K-D,K-H,K-D-R,K-H-R,R-RULE', '--output-dir', str(output)],
                       env=dict(os.environ, PYTHONHASHSEED=seed), capture_output=True)
        assert completed.returncode == 0
        manifest = json.loads((output / 'manifest.json').read_text(encoding='utf-8'))
        assert manifest['status'] == 'PARTIAL' and manifest['boundaryViolations'] == []
        assert manifest['configuration']['pythonHashSeed'] == '20261031'
        rows = [json.loads(line) for line in (output / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
        spec_rows = [r for r in rows if r['caseId'] in [f'case-{i:03d}' for i in range(41, 45)] and r['experiment'] == 'R-RULE']
        assert len(spec_rows) == 4
        assert all(r['result']['recommendations'] and r['scores']['constraint.attributes']['value'] == 1
                   and r['scores']['recommendationCoverage']['value'] == 1 for r in spec_rows)
        for r in rows:
            r.pop('latencyMs', None)
            r.get('result', {}).pop('latencyMs', None)
        results.append(rows)
    assert results[0] == results[1]


def test_runner_does_not_truncate_tail_gold_skus_and_isolates_internal_knowledge_egress(tmp_path):
    from evaluation.runner import offers_for
    data = load()
    last_case = next(c for c in data['cases'] if c['caseId'] == 'case-120')
    offers = offers_for(data, last_case)
    offer_ids = {o['skuId'] for o in offers}
    assert len(offers) > 300
    assert {'s119-0', 's239-0'} <= offer_ids

    # 内部文档（MERCHANT_INTERNAL / PLATFORM_INTERNAL）在受控外部嵌入模式下绝不可外发。
    external_embed_inputs = []
    def spy_handler(request):
        from evaluation.provenance import controlled_response
        if request.url.path.endswith('/embeddings'):
            body = json.loads(request.content)
            external_embed_inputs.extend(body.get('input', []))
        return controlled_response(request)

    path = new_run(tmp_path / 'egress-isolation')
    result = run(data, path, split='smoke', profile='controlled', experiments=('K-H', 'R-RULE'), handler=spy_handler)
    assert result['exitCode'] == 0 and result['boundaryViolations'] == []
    assert result['configuration']['fixtureOfferPool'] == 'ALL_ELIGIBLE'
    assert result['configuration']['knowledgeEgressPolicy'] == 'PUBLIC_ONLY'
    internal_docs = [d for d in data['knowledge'] if d['visibility'] != 'PUBLIC']
    public_docs = [d for d in data['knowledge'] if d['visibility'] == 'PUBLIC']
    assert external_embed_inputs
    assert any(d['content'][:20] in text for d in public_docs for text in external_embed_inputs)
    assert all('内部评测识别符' not in text and '不得向未授权者披露' not in text for text in external_embed_inputs)
    assert all(d['content'] not in text for d in internal_docs for text in external_embed_inputs)
    rows = [json.loads(line) for line in (path / 'cases.jsonl').read_text(encoding='utf-8').splitlines()]
    pk_row = next(r for r in rows if r['caseId'] == 'case-071' and r['experiment'] == 'R-RULE')
    assert pk_row['result']['recommendations'] == []
    assert pk_row['scores']['requestSuccess']['value'] == 1
    assert pk_row['scores']['evidenceCoverage']['value'] == 1
    assert pk_row['scores']['recommendationCoverage']['value'] is None
    followup_row = next(r for r in rows if r['caseId'] == 'case-101' and r['experiment'] == 'R-RULE')
    assert followup_row['scores']['requestSuccess']['value'] == 1


def test_java_prepare_records_semantic_provenance_for_every_experiment(tmp_path):
    """同一用例连续执行 P-D/P-H/P-H-R/P-TERMS 时，评测索引不得命中读缓存而丢失语义来源证据。"""
    from evaluation.java_adapter import prepare
    data = load()
    exps = ('P-L', 'P-D', 'P-H', 'P-H-R', 'P-TERMS')
    plan = prepare(tmp_path / 'java-input.json', data, split='smoke', profile='controlled', experiments=exps)
    assert len(plan['records']) == len(data['splits']['smoke']) * len(exps)
    for rec in plan['records']:
        assert rec['status'] == 'EXECUTED'
        if rec['experiment'] != 'P-L':
            for comp in ('embedding', 'productVector'):
                proof = rec['provenance'][comp]
                assert proof['source'] == ['STUB'], f"{rec['caseId']}/{rec['experiment']} missing {comp} provenance"
                assert proof['success'] >= 1 and proof['failure'] == 0


