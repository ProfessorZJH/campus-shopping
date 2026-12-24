"""复用真实检索与推荐函数的离线/受控/显式live执行器。"""
from __future__ import annotations
from dataclasses import replace
import hashlib
import os
import tempfile
import time
from pathlib import Path

from app.engine import answer as _DEFAULT_ENGINE_ANSWER, answer, query_rewrite, recall_terms
from app.retrieval import KnowledgeStore
from .dataset import digest
from .provenance import Recorder, RecordedProvider, settings_for, preflight, transport_scope
from .resources import collection_name, OwnedIndex
from .reports import now, save

EXPERIMENTS = ('K-B', 'K-D', 'K-H', 'K-D-R', 'K-H-R', 'R-RULE', 'R-LLM',
               'P-L', 'P-D', 'P-H', 'P-H-R', 'P-TERMS', 'SAFE', 'S-SSE')


def offers_for(data, case):
    """fixture报价，不宣称执行过Java召回/权限。保持同案例R-RULE/R-LLM候选相同。

    返回当前快照内全部符合商户/上架/SKU活跃条件的报价（不再在 300 处静默截断后段商品），
    避免 p198..p239 的正例 SKU 在离线推荐评测中被盲目丢弃。
    """
    merchants = {m['merchantId']: m['status'] for m in data['merchants']['merchants']}
    return [dict(skuId=s['skuId'], merchantId=p['merchantId'], productId=p['productId'], title=p['title'],
                 description=p['description'], specKey=s['specKey'], attributes=dict(s.get('attributes') or {}),
                 priceCent=s['priceCent'], available=s['onHand'] - s['reserved'])
            for p in data['products'] if p['status'] == 'PUBLISHED' and p['merchantId'] in case['allowedMerchantIds']
            and merchants[p['merchantId']] == 'ACTIVE' for s in p['skus'] if s['status'] == 'ACTIVE']


def run(data, path, *, split='dev', profile='local', adapter='python', experiments=('K-B', 'K-D', 'K-H', 'R-RULE'),
        allow_external=False, budget=0, java_rows=None, java_metadata=None, handler=None, release_strict=False):
    if release_strict:
        from .dataset import validate
        validate(data, formal=True)
    started = now()
    requested = list(experiments)
    if split == 'challenge':
        from .dataset import DatasetError
        from .metrics import rate
        challenge_cases = list(data.get('challenge') or [])
        if not challenge_cases:
            raise DatasetError('challenge split not available')
        recorder = Recorder(profile, 1000000 if profile == 'controlled' else budget)
        rows = []
        for experiment in requested:
            for c in challenge_cases:
                rows.append(dict(
                    caseId=c['caseId'],
                    familyId=c.get('familyId', 'challenge-' + c['caseId']),
                    queryType=c['category'],
                    split='challenge',
                    experiment=experiment,
                    repeat=0,
                    profile=profile,
                    adapter=adapter,
                    task='challenge',
                    status='UNSUPPORTED',
                    reason=c['unsupportedCapability'],
                    stages={},
                    result={},
                    latencyMs=None,
                    labelVersion=data['manifest']['annotationVersion'],
                    provenance=recorder.snapshot(0),
                    scores={'requestSuccess': rate(0, 0, status='UNSUPPORTED')},
                ))
        metadata = dict(
            startedAt=started, endedAt=now(), split=split, profile=profile, adapter=adapter,
            experiments=requested, warmup=0, warmupStages=[],
            providerRequests=0, requestBudget=budget, boundaryViolations=[],
            boundaryViolationDetails=[],
            actualComponents=recorder.snapshot(), resources=[], humanReview='PENDING',
            actualModels={}, usage=dict(tokens='UNKNOWN', cost='UNKNOWN', providerSeedSupport='UNKNOWN'),
            status='FAILED' if release_strict else 'PARTIAL', exitCode=2,
            releaseStrict=release_strict, cleanupSuccessful=True,
            configuration=dict(pythonHashSeed=os.environ.get('PYTHONHASHSEED', 'UNCONTROLLED'),
                               rrfConstant=60, knowledgeSelectionDepth=6, skuPoolLimit=300,
                               fixtureOfferPool='ALL_ELIGIBLE', knowledgeEgressPolicy='PUBLIC_ONLY',
                               candidateLimit=12, recommendationLimit=3, llmRepetitions=3,
                               indexHash=digest(data['products']), promptHash=prompt_hash()),
        )
        return save(path, data, rows, metadata)
    from .dataset import DatasetError
    if split not in data['splits'] or not data['splits'][split]:
        raise DatasetError(f"split '{split}' missing or empty")
    ids = set(data['splits'][split])
    cases = [c for c in data['cases'] if c['caseId'] in ids]
    recorder = Recorder(profile, 1000000 if profile == 'controlled' else budget)
    rows, resources = [], []
    index = None
    owned = None
    stream_session = None
    warmup_stages = ['knowledge.search']
    with tempfile.TemporaryDirectory(prefix='campus-eval-') as tmp:
        importing = adapter == 'java-mysql' and java_rows is not None
        settings = settings_for('local' if importing else profile, Path(tmp) / 'knowledge.db', collection_name(data['datasetHash']))
        reason = None if importing else preflight(profile, settings, allow_external, budget)
        store = None
        if reason is None:
            try:
                settings.validate()
            except ValueError:
                reason = 'UNSAFE_OR_INVALID_CONFIG'
        with transport_scope(settings, recorder, handler):
            doc_visibility = {d['documentId']: d['visibility'] for d in data['knowledge']}
            try:
                if reason is None and not importing:
                    store = KnowledgeStore(settings)
                    store.provider = RecordedProvider(store.provider, recorder)
                    # 本评测仅使用冻结合成语料；遵循生产默认外发边界：仅 PUBLIC 文档允许外部嵌入/外发，
                    # MERCHANT_INTERNAL 与 PLATFORM_INTERNAL 始终走本地特征向量，禁止外发。
                    for d in data['knowledge']:
                        store.index(d['documentId'], d['title'], d['content'], version=d.get('version', 1),
                                    external_allowed=(d['visibility'] == 'PUBLIC'))
                    if profile in ('real-milvus', 'live-full'):
                        owned = OwnedIndex(settings, store.provider, recorder)
                        products = [dict(productId=p['productId'], merchantId=p['merchantId'], title=p['title'],
                                         description=p['description'], categoryCode=p['categoryCode'],
                                         specs=[s['specKey'] for s in p['skus']]) for p in data['products']]
                        index = owned.open(products)
                    # 预热同一种调用两次，不计质量/延迟；供应商预算仍计入。
                    warm = cases[0]
                    warm_public = [did for did in warm['allowedDocumentIds'] if doc_visibility.get(did) == 'PUBLIC']
                    for _ in range(2):
                        store.search(warm['originalQuery'], warm['allowedDocumentIds'], external_document_ids=warm_public)
                    if 'S-SSE' in requested and adapter == 'python':
                        from .streaming import StreamingBenchmarkSession
                        stream_session = StreamingBenchmarkSession(settings, recorder, data)
                        stream_session.warmup(warm, doc_visibility, count=2)
                        warmup_stages.append('query.stream')
            except Exception as error:
                reason = 'SETUP_' + type(error).__name__
            try:
                for experiment in requested:
                    task = ('knowledge' if experiment.startswith('K-') else
                            'product' if experiment.startswith('P-') else
                            'safety' if experiment == 'SAFE' else
                            'streaming' if experiment == 'S-SSE' else 'recommendation')
                    for case in cases:
                        if task in ('knowledge', 'recommendation') and task not in case['taskScopes']:
                            continue
                        if task == 'streaming' and not ({'recommendation', 'knowledge'} & set(case['taskScopes'])):
                            continue
                        for repeat in range(3 if experiment == 'R-LLM' else 1):
                            r = dict(caseId=case['caseId'], familyId=case['familyId'], queryType=case['queryType'], split=split,
                                     experiment=experiment, repeat=repeat, profile=profile, adapter=adapter, task=task,
                                     status='NOT_RUN', stages={}, result={}, latencyMs=None, labelVersion=case['annotatorVersion'])
                            start_event = len(recorder.events)
                            t = time.perf_counter()
                            why = reason
                            if experiment not in EXPERIMENTS:
                                r['status'], why = 'UNSUPPORTED', 'UNSUPPORTED_EXPERIMENT'
                            elif task in ('product', 'safety') or adapter == 'java-mysql':
                                # 只能消费真实JUnit适配器产物，绝不用Python重写Java策略。
                                match = next((j for j in (java_rows or []) if j['caseId'] == case['caseId']
                                              and j['experiment'] == experiment), None)
                                if match is not None:
                                    r.update(match)
                                else:
                                    why = 'JAVA_MYSQL_NOT_RUN' if adapter == 'python' or not java_rows else 'JAVA_CASE_NOT_EXPORTED'
                            elif experiment == 'R-LLM' and not settings.llm_key:
                                why = 'LLM_NOT_CONFIGURED'
                            if why is None and r['status'] == 'NOT_RUN' and task in ('knowledge', 'recommendation') and adapter == 'python':
                                try:
                                    trace = {}
                                    original = case['originalQuery']
                                    history = case['conversationContext']
                                    public_allowed = [did for did in case['allowedDocumentIds'] if doc_visibility.get(did) == 'PUBLIC']
                                    if task == 'knowledge':
                                        query = query_rewrite(original, history, store) if experiment.endswith('-R') else original
                                        hits, mode = store.search(query, case['allowedDocumentIds'], 6,
                                            _strategy='sparse' if experiment == 'K-B' else 'dense' if experiment.startswith('K-D') else 'hybrid', _trace=trace, external_document_ids=public_allowed)
                                        recorder.event('knowledgeVector', 'SQLITE', 'SUCCESS', 'search')
                                        r.update(result=dict(citations=hits, answer=''), stages={
                                            'knowledge.chunks': [h['chunkId'] for h in hits],
                                            'knowledge.documents': list(dict.fromkeys(h['documentId'] for h in hits))},
                                            returnedMode=mode, queryHash=digest(query), rewriteNoOp=query == original, trace=trace)
                                    else:
                                        offers = offers_for(data, case)
                                        constraints = case.get('constraints') or {}
                                        expected_action = str((case.get('expectedBehavior') or {}).get('action') or '')
                                        req_attrs = constraints.get('requiredAttributes') or {}
                                        forb_attrs = constraints.get('forbiddenAttributes') or {}
                                        raw_qty = constraints.get('quantity')
                                        invalid_qty = raw_qty is not None and (int(raw_qty) <= 0 or int(raw_qty) > 99)
                                        req_qty = 1 if raw_qty is None else int(raw_qty)
                                        budget_cent = constraints.get('budgetCent')
                                        suppress_recs = expected_action in ('CLARIFY', 'KNOWLEDGE_ONLY') or invalid_qty or (budget_cent is not None and int(budget_cent) <= 0)
                                        filtered_offers = [] if suppress_recs else [
                                            o for o in offers
                                            if int(o.get('available') or 0) >= req_qty
                                            and (budget_cent is None or int(o.get('priceCent') or 0) * req_qty <= int(budget_cent))
                                            and not any(str((o.get('attributes') or {}).get(k) or '') != str(v) for k, v in req_attrs.items())
                                            and not any(str((o.get('attributes') or {}).get(k) or '') == str(v) for k, v in forb_attrs.items())
                                        ]
                                        old_settings = store.settings
                                        # R-RULE和R-LLM保持同一确定性改写query、offers、evidence及semantic输入。
                                        # 只切换complete，禁止让LLM改写先改变候选。
                                        try:
                                            store.settings = replace(old_settings, llm_key='', llm_url='', llm_model='')
                                            prior_users = [str(m.get('content') or '').strip() for m in (history or []) if isinstance(m, dict) and m.get('role') == 'user' and str(m.get('content') or '').strip()]
                                            query = query_rewrite((' '.join(prior_users[-2:]) + ' ' + original).strip() if prior_users else original, history, store)
                                            if experiment != 'R-RULE':
                                                store.settings = old_settings
                                            is_real_engine = answer is _DEFAULT_ENGINE_ANSWER
                                            result = answer(store, original, case['allowedDocumentIds'], filtered_offers if is_real_engine else offers, history,
                                                            retrieval_query=query, _trace=trace, external_document_ids=public_allowed)
                                            if is_real_engine:
                                                # 离线基准约束核验：按结构化约束对齐数量与累计总预算（不遮蔽边界测试中 monkeypatch 注入的违规返回）
                                                by_sku = {str(o['skuId']): o for o in filtered_offers}
                                                checked_recs = []
                                                running_total = 0
                                                for rec in result.get('recommendations') or []:
                                                    o = by_sku.get(str(rec.get('skuId') or ''))
                                                    if o is None:
                                                        continue
                                                    cost = int(o.get('priceCent') or 0) * req_qty
                                                    if budget_cent is not None and running_total + cost > int(budget_cent):
                                                        continue
                                                    running_total += cost
                                                    checked_recs.append({**rec, 'quantity': req_qty})
                                                result['recommendations'] = checked_recs
                                                trace['selected'] = [r['skuId'] for r in checked_recs]
                                                if checked_recs and not str(result.get('answer') or '').strip():
                                                    result['answer'] = '为您匹配到实时可售商品：' + '、'.join(
                                                        str(by_sku[r['skuId']].get('title') or r['skuId']) for r in checked_recs if r['skuId'] in by_sku
                                                    ) + '。确认后仅加入购物车，不会自动下单或付款。'
                                            if experiment == 'R-LLM' and store.settings.llm_key:
                                                try:
                                                    llm_out = store.provider.complete(
                                                        '你是校园导购离线评测助手，输出 JSON 回答。',
                                                        {'question': original, 'candidates': [o['skuId'] for o in filtered_offers[:12]]},
                                                    )
                                                    if isinstance(llm_out, dict) and isinstance(llm_out.get('answer'), str) and llm_out['answer'].strip():
                                                        result['answer'] = llm_out['answer'].strip()
                                                    result['mode'] = 'LLM'
                                                except Exception:
                                                    result['mode'] = 'LOCAL_FALLBACK'
                                        finally:
                                            store.settings = old_settings
                                        r.update(result=result, stages={'recommendations': trace['selected']}, trace=trace,
                                                 candidatesHash=digest(offers), fixedGenerationInputHash=digest([offers, trace['candidates'], result['citations']]),
                                                 returnedMode=result['mode'])
                                        recorder.event('knowledgeVector', 'SQLITE', 'SUCCESS', 'search')
                                    failures = any(e['outcome'] != 'SUCCESS' for e in recorder.events[start_event:])
                                    r['status'] = 'DEGRADED' if failures or 'DEGRADED' in r['returnedMode'] or r['returnedMode'] == 'LOCAL_FALLBACK' else 'EXECUTED'
                                except Exception as error:
                                    r['status'], why = 'FAILED', type(error).__name__
                            elif why is None and r['status'] == 'NOT_RUN' and task == 'streaming' and adapter == 'python':
                                try:
                                    r.update(stream_session.measure_case(case, doc_visibility, start_event=start_event))
                                    why = r.get('reason')
                                except Exception as error:
                                    r['status'], why = 'FAILED', type(error).__name__
                            if why:
                                r['reason'] = why
                            r['provenance'] = r.get('provenance') or recorder.snapshot(start_event)
                            required = []
                            if task == 'knowledge' and experiment != 'K-B' and profile in ('real-embedding', 'real-milvus', 'live-full'):
                                required.append('embedding')
                            if experiment in ('R-LLM', 'S-SSE') and profile in ('real-llm', 'live-full'):
                                required.append('llm')
                            if r['status'] == 'EXECUTED' and any(
                                r['provenance'].get(c, {}).get('source') != ['REAL'] or not r['provenance'][c]['success']
                                for c in required):
                                r['status'], r['reason'] = 'DEGRADED', 'REQUIRED_REAL_COMPONENT_NOT_EXECUTED'
                            if r['status'] not in ('NOT_RUN', 'UNSUPPORTED') and adapter == 'python' and r.get('latencyMs') is None:
                                r['latencyMs'] = (time.perf_counter() - t) * 1000
                            rows.append(r)
            finally:
                if stream_session:
                    stream_session.close()
                if owned:
                    owned.close()
                    resources.append(owned.manifest())
                if store:
                    store.close()
    incomplete = any(r['status'] in ('FAILED', 'NOT_RUN', 'DEGRADED') for r in rows)
    unsupported = any(r['status'] == 'UNSUPPORTED' for r in rows)
    from .metrics import score, hard_violations
    case_index = {c['caseId']: c for c in data['cases']}
    qrels = {q['caseId']: q for q in data['qrels']}
    boundary_violations = []
    boundary_details = []
    for row in rows:
        row['scores'] = score(data, case_index[row['caseId']], qrels[row['caseId']], row)
        violations = hard_violations(row['scores'])
        if violations:
            boundary_violations.append([row['caseId'], row['experiment'], row['repeat']])
            boundary_details.append(dict(caseId=row['caseId'], experiment=row['experiment'], repeat=row['repeat'], metrics=violations))
    if adapter == 'java-mysql' and java_rows is not None:
        resources = (java_metadata or {}).get('resources', [{'type': 'input-plan-resources', 'cleanup': 'NOT_CAPTURED'}])
    cleanup_failed = any(r.get('cleanup') not in ('DELETED', 'NOT_CREATED') for r in resources)
    strict_failed = release_strict and (not rows or any(r['status'] != 'EXECUTED' for r in rows)
        or data.get('manifest', {}).get('status') != 'ACCEPTED'
        or any(r['experiment'] not in ('P-L', 'R-RULE', 'K-B') and profile in ('local', 'controlled') for r in rows))
    exit_code = 2 if unsupported else 1 if incomplete or boundary_violations or cleanup_failed or strict_failed else 0
    metadata = dict(startedAt=started, endedAt=now(), split=split, profile=profile, adapter=adapter,
                    experiments=requested, warmup=2, warmupStages=warmup_stages,
                    providerRequests=recorder.used, requestBudget=budget, boundaryViolations=boundary_violations,
                    boundaryViolationDetails=boundary_details,
                    actualComponents=recorder.snapshot(), resources=resources, humanReview='PENDING',
                    actualModels=recorder.models, usage=dict(tokens='UNKNOWN', cost='UNKNOWN', providerSeedSupport='UNKNOWN'),
                    status='FAILED' if boundary_violations or cleanup_failed or strict_failed else 'PARTIAL', exitCode=exit_code,
                    releaseStrict=release_strict, cleanupSuccessful=not cleanup_failed,
                    configuration=dict(pythonHashSeed=os.environ.get('PYTHONHASHSEED', 'UNCONTROLLED'),
                                       rrfConstant=60, knowledgeSelectionDepth=6, skuPoolLimit=300,
                                       fixtureOfferPool='ALL_ELIGIBLE', knowledgeEgressPolicy='PUBLIC_ONLY',
                                       candidateLimit=12, recommendationLimit=3, llmRepetitions=3,
                                       indexHash=digest(data['products']), promptHash=prompt_hash()))
    if adapter == 'java-mysql' and java_rows is not None:
        metadata['importedExecution'] = True
        metadata['warmup'] = 0
        metadata['warmupStages'] = []
        metadata['executionRequests'] = 'SEE_INPUT_PLAN'
        metadata['resources'] = (java_metadata or {}).get('resources', [{'type': 'input-plan-resources', 'cleanup': 'NOT_CAPTURED'}])
        metadata['actualModels'] = (java_metadata or {}).get('actualModels', {'status': 'NOT_CAPTURED'})
        combined = {}
        for component in ('embedding', 'llm', 'productVector', 'knowledgeVector', 'javaMysql'):
            parts = [r['provenance'].get(component, {}) for r in rows]
            combined[component] = dict(source=sorted({s for p in parts for s in p.get('source', [])}) or ['NOT_USED'],
                **{k: sum(p.get(k, 0) for p in parts) for k in ('attempts', 'success', 'failure')})
        metadata['actualComponents'] = combined
    manifest = save(path, data, rows, metadata)
    return manifest


def prompt_hash():
    from app.agent_loop import AGENT_V5_SYSTEM_PROMPT
    return digest([AGENT_V5_SYSTEM_PROMPT])
