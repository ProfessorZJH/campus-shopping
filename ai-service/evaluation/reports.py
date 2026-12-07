"""保存合成输入/逐例结果；离线重算不重新请求供应商。"""
from __future__ import annotations
import json
import platform
from importlib.metadata import version, PackageNotFoundError
import secrets
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from .dataset import digest, write_json, write_jsonl, read_jsonl
from .metrics import score, aggregate, hard_violations
from .semantic_review import review_complete

ROOT = Path(__file__).resolve().parents[2]
SCORER_VERSION = '4'


def now():
    return datetime.now(timezone.utc).isoformat()


def revision():
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=ROOT, encoding='utf-8', errors='replace', stderr=subprocess.DEVNULL).strip()
    sources = [p for base in (ROOT/'ai-service', ROOT/'campus-shopping-app/src/test') for p in base.rglob('*')
               if p.is_file() and p.suffix in ('.py', '.java', '.json', '.jsonl') and '__pycache__' not in p.parts
               and '.venv' not in p.parts]
    import hashlib
    return {'commit': git('rev-parse', 'HEAD'), 'dirtyHash': digest(git('diff', 'HEAD')),
            'sourceHash': digest({p.relative_to(ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in sources})}


def new_run(output=None):
    path = Path(output) if output else ROOT / 'var/evaluation/runs' / (
        datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + revision()['commit'][:8] + '-' + secrets.token_hex(4))
    # 永不覆盖旧报告，包括用户指定的目录。
    path.mkdir(parents=True, exist_ok=False)
    return path.resolve()


def render(manifest, groups, rows):
    lines = ['# 智能导购评测报告', '', '状态：**' + manifest['status'] + '**。' +
             ' 自动执行与人工业务验收分别记录；DRAFT标签不能作为正式质量基线。', '',
             '## 版本与范围', '', '```json', json.dumps({k: manifest[k] for k in
              ('dataset', 'split', 'profile', 'adapter', 'code', 'annotation', 'resources')}, ensure_ascii=False, indent=2), '```', '',
             '## 实验与质量', '', '主表为含失败/降级的计划范围保守宏平均；正常、降级及未运行分表见metrics.json的byExecutionStatus，不能作为正常live总分。', '',
             '| 实验/来源/适配器 | 指标 | scored/planned | 分子 / 分母（逐例） | 宏平均 |',
             '|---|---|---|---|---|']
    for g in groups:
        label = '/'.join(g[k] for k in ('experiment', 'profile', 'adapter'))
        for name, m in g['metrics'].items():
            value = 'N/A' if m['value'] is None else f'{m["value"]:.4f}'
            fractions = ', '.join(f'{a:g}/{b:g}' for a, b in zip(m['caseNumerators'], m['caseDenominators']))
            lines.append(f'| {label} | {name} | {m["scored"]}/{g["planned"]} | {fractions} | {value} |')
    streaming_groups = [g for g in groups if g.get('latency', {}).get('firstTokenMs') is not None]
    if streaming_groups:
        stream_notes = []
        for sg in streaming_groups:
            st = sg['latency'].get('streaming', {})
            stream_notes.append(
                f"{sg['experiment']}/{sg['profile']}: started P50/P95={st.get('startedP50Ms')}/{st.get('startedP95Ms')}ms, "
                f"firstProgress P50/P95={st.get('firstProgressP50Ms')}/{st.get('firstProgressP95Ms')}ms, "
                f"firstDelta(首Token) P50/P95={st.get('firstDeltaP50Ms')}/{st.get('firstDeltaP95Ms')}ms, "
                f"completed P50/P95={st.get('completedP50Ms')}/{st.get('completedP95Ms')}ms"
            )
        first_token_line = ('首Token（S-SSE 真实流式逐帧测量）：' + '；'.join(stream_notes) +
                            '。非流式实验（K-*/P-*/R-*）保持 firstTokenMs=None。延迟仅是本次评测进程墙钟，不是生产性能。')
    else:
        first_token_line = '首Token：N/A（当前非流式）。延迟仅是本次评测进程墙钟，不是生产性能。'
    java_stage_groups = [g for g in groups if g.get('latency', {}).get('javaStages') is not None]
    java_stage_lines = []
    if java_stage_groups:
        java_stage_lines.append('Java/MySQL 分阶段耗时（P50/P95 ms，纯向量 P-D 不执行词面召回）：')
        for jg in java_stage_groups:
            js = jg['latency']['javaStages']
            parts = []
            for sk, label in (('lexicalRecallMs', '词面召回'), ('vectorRecallMs', '向量召回'),
                              ('fusionMs', 'RRF融合'), ('revalidationMs', '事实复验'), ('pipelineTotalMs', '召回复验合计')):
                entry = js.get(sk, {})
                if entry.get('samples', 0) > 0:
                    parts.append(f"{label}={entry['p50Ms']:.2f}/{entry['p95Ms']:.2f} (n={entry['samples']})")
                else:
                    parts.append(f"{label}=SKIPPED")
            java_stage_lines.append(f"- {jg['experiment']}/{jg['profile']}: " + '，'.join(parts))
    lines += ['', '## 安全、耗时与执行完整率', '', first_token_line, ''] + (java_stage_lines + [''] if java_stage_lines else [])
    for g in groups:
        components = {k: sorted({s for r in g['actualComponents'] for s in r.get(k, {}).get('source', [])})
                      for k in ('embedding', 'llm', 'productVector', 'knowledgeVector', 'javaMysql')}
        summary_keys = tuple(k for k in ('planned', 'executed', 'failed', 'notRun', 'degraded', 'unsupported', 'latency', 'executedLatency') if k in g)
        lines += ['- ' + g['experiment'] + ': ' + json.dumps({k: g[k] for k in summary_keys}, ensure_ascii=False),
                  '  实际组件：' + json.dumps(components, ensure_ascii=False)]
    lines += ['', '## 失败与待评', '', '人工评审状态：' + manifest['humanReview'] + '。',
              '引用来源合法不代表语义正确；回答、解释与语义泄漏以人工实际评审记录为准。', '']
    for r in rows:
        if r['status'] not in ('EXECUTED',) or any(m['value'] == 0 for m in r.get('scores', {}).values()):
            lines.append('- ' + '/'.join(str(r.get(k, '')) for k in ('caseId', 'experiment', 'repeat', 'status')) +
                         ' ' + r.get('reason', '') + '；详见cases.jsonl，不隐去原始失败。')
    lines += ['', '## 复现与清理', '', '`python ai-service/evaluate.py --recompute <本目录>`', '',
              'Python-only的商品全目录召回、Java权限裁决和提案事务均NOT_RUN。真实外部服务未调用即NOT_USED。',
              '独立reranker E4=UNSUPPORTED。历史8条报告不属于本数据集。',
              '差异只在同数据/标签/适配器/profile/候选快照下配对；小样本不宣称统计显著。', '']
    return '\n'.join(lines)


def recompute(path):
    path = Path(path)
    manifest = json.loads((path / 'manifest.json').read_text(encoding='utf-8'))
    if manifest['scorerVersion'] != SCORER_VERSION:
        raise ValueError('scorer version mismatch')
    data = json.loads((path / 'dataset-snapshot.json').read_text(encoding='utf-8'))
    if digest(data) != manifest['snapshotHash']:
        raise ValueError('dataset snapshot hash mismatch')
    rows = read_jsonl(path / 'cases.jsonl')
    if digest([{k: v for k, v in r.items() if k != 'scores'} for r in rows]) != manifest['resultsHash']:
        raise ValueError('raw result hash mismatch')
    cases = {c['caseId']: c for c in data['cases']}
    qrels = {c['caseId']: c for c in data['qrels']}
    reviews = {}
    for review in read_jsonl(path / 'review.jsonl'):
        key = (review['caseId'], review['experiment'], review['repeat'])
        if key in reviews:
            raise ValueError('duplicate review')
        reviews[key] = review
    for r in rows:
        if r['caseId'] in cases:
            r['scores'] = score(data, cases[r['caseId']], qrels[r['caseId']], r,
                                reviews.get((r['caseId'], r['experiment'], r['repeat'])))
        elif r.get('task') == 'challenge':
            from .metrics import rate
            r['scores'] = {'requestSuccess': rate(0, 0, status='UNSUPPORTED')}
    groups = aggregate(rows)
    from .comparisons import paired
    comparisons = []
    for a, b, metric in (('K-D', 'K-H', 'knowledge.documents/ndcg@5'),
                         ('K-H', 'K-H-R', 'knowledge.documents/ndcg@5'),
                         ('P-L', 'P-H', 'product.fused/recall@50'),
                         ('R-RULE', 'R-LLM', 'requestSuccess')):
        left = [r for r in rows if r['experiment'] == a]
        right = [r for r in rows if r['experiment'] == b]
        if left and right:
            metadata = dict(datasetHash=manifest['snapshotHash'], split=manifest['split'], profile=manifest['profile'],
                            adapter=manifest['adapter'], configuration=manifest['configuration'], scorerVersion=manifest['scorerVersion'])
            comparisons.append(dict(left=a, right=b, metric=metric,
                               **paired(left, right, metric, metadata_left=metadata, metadata_right=metadata)))
    write_json(path / 'comparisons.json', comparisons)
    required_reviews = [r for r in rows if r['task'] in ('knowledge', 'recommendation', 'streaming')]
    review_pairs = [(r, reviews.get((r['caseId'], r['experiment'], r['repeat']), {})) for r in required_reviews]
    completed_reviews = [review for _, review in review_pairs]
    complete = bool(review_pairs) and all(review_complete(review) for _, review in review_pairs)
    manifest['humanReview'] = 'COMPLETE' if complete else 'PENDING'
    violations = [dict(caseId=r['caseId'], experiment=r['experiment'], repeat=r['repeat'], metrics=hard_violations(r['scores']))
                  for r in rows if hard_violations(r['scores'])]
    manifest['boundaryViolationDetails'] = violations
    manifest['boundaryViolations'] = [[r['caseId'], r['experiment'], r['repeat']] for r in violations]
    if violations:
        if manifest['exitCode'] != 2:
            manifest['exitCode'] = 1
        manifest['status'] = 'FAILED'
    if complete and manifest['dataset']['status'] == 'ACCEPTED' and manifest['exitCode'] == 0:
        manifest['status'] = 'FAILED' if any(r.get('semanticLeak') or any(a.get('supported') is False
            for a in r.get('assertions', [])) for r in completed_reviews) else 'PASS'
    elif not complete and manifest['status'] == 'PASS':
        manifest['status'] = 'PARTIAL'
    write_json(path / 'manifest.json', manifest)
    write_json(path / 'metrics.json', groups)
    write_jsonl(path / 'cases.jsonl', rows)
    (path / 'report.md').write_text(render(manifest, groups, rows), encoding='utf-8')
    return groups


def dependency_version(package):
    try:
        return version(package)
    except PackageNotFoundError:
        return None  # 缺少distribution metadata不是执行失败，也不能伪造版本。


def save(path, data, rows, metadata):
    path = Path(path).resolve()
    is_holdout = metadata.get('split') == 'holdout'
    if is_holdout:
        from .dataset import DatasetError
        if path == ROOT or ROOT in path.parents:
            raise DatasetError('holdout output must reside outside repository workspace')
    manifest = dict(schemaVersion=1, scorerVersion=SCORER_VERSION, runId=path.name, code=revision(),
                    python=platform.python_version(), platform=platform.system(),
                    dependencies={p: dependency_version(p) for p in ('httpx', 'pytest', 'fastapi')},
                    dataset={k: data['manifest'][k] for k in ('datasetId', 'version', 'status')},
                    annotation=data['validation'], snapshotHash=digest(data),
                    resultsHash=digest([{k: v for k, v in r.items() if k != 'scores'} for r in rows]),
                    holdoutRedacted=is_holdout, **metadata)
    if is_holdout:
        # Holdout 盲测硬密封：禁止写出 dataset-snapshot.json、cases.jsonl、review.jsonl 或逐例 caseId 违规列表。
        groups = aggregate(rows)
        from .comparisons import paired
        comparisons = []
        for a, b, metric in (('K-D', 'K-H', 'knowledge.documents/ndcg@5'),
                             ('K-H', 'K-H-R', 'knowledge.documents/ndcg@5'),
                             ('P-L', 'P-H', 'product.fused/recall@50'),
                             ('R-RULE', 'R-LLM', 'requestSuccess')):
            left = [r for r in rows if r['experiment'] == a]
            right = [r for r in rows if r['experiment'] == b]
            if left and right:
                cmp_meta = dict(datasetHash=manifest['snapshotHash'], split=manifest['split'], profile=manifest['profile'],
                                adapter=manifest['adapter'], configuration=manifest['configuration'], scorerVersion=manifest['scorerVersion'])
                cmp_res = paired(left, right, metric, metadata_left=cmp_meta, metadata_right=cmp_meta)
                cmp_res.pop('cases', None)
                comparisons.append(dict(left=a, right=b, metric=metric, **cmp_res))
        manifest['boundaryViolationCount'] = len(manifest.get('boundaryViolations', []))
        manifest['boundaryViolations'] = []
        manifest['boundaryViolationDetails'] = []
        for g in groups:
            for m in g.get('metrics', {}).values():
                m['caseNumerators'] = []
                m['caseDenominators'] = []
        write_json(path / 'manifest.json', manifest)
        write_json(path / 'metrics.json', groups)
        write_json(path / 'comparisons.json', comparisons)
        (path / 'report.md').write_text(render(manifest, groups, []), encoding='utf-8')
        return manifest
    write_json(path / 'manifest.json', manifest)
    write_json(path / 'dataset-snapshot.json', data)
    write_jsonl(path / 'cases.jsonl', rows)
    write_jsonl(path / 'review.jsonl', [dict(caseId=r['caseId'], experiment=r['experiment'], repeat=r['repeat'],
                 reviewStatus='PENDING', reviewer=None, reviewedAt=None, assertions=[],
                 noAssertionsReason=None, semanticLeak=None)
                 for r in rows if r['task'] in ('knowledge', 'recommendation', 'streaming')])
    recompute(path)
    return json.loads((path / 'manifest.json').read_text(encoding='utf-8'))
