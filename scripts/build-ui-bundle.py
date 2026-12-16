#!/usr/bin/env python3
"""从唯一 frontend/src 构建同源 UI；--check 拒绝源码/快照漂移，--out 用于独立构建。"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / 'frontend'
STATIC = ROOT / 'campus-shopping-app/src/main/resources/static'


def build(output):
    subprocess.run(['node', str(UI/'scripts/build.mjs'), '--out='+str(output)], check=True, cwd=ROOT)


def snapshots(output, check=False):
    # 禁止把原始 .vue/.ts/.js 前端源码拷贝进交付静态产物或公开目录（仅允许打包根脚本 ui.bundle.js 与样式模块）。
    forbidden_sources = [
        p.relative_to(output).as_posix()
        for p in (output / 'src').rglob('*')
        if p.is_file() and p.suffix.lower() in {'.vue', '.ts', '.js', '.mjs', '.cjs'}
    ] if (output / 'src').exists() else []
    if forbidden_sources:
        raise SystemExit('Forbidden raw frontend source in UI build output: ' + ', '.join(sorted(forbidden_sources)[:5]))
    mappings = [(output/'ui.bundle.js', UI/'ui.bundle.js'), (output/'ui-build.json', UI/'ui-build.json')]
    if (output/'chunks').is_dir():
        for chunk in (output/'chunks').rglob('*'):
            if chunk.is_file():
                mappings.append((chunk, UI/chunk.relative_to(output)))
    for source in output.rglob('*'):
        if source.is_file():
            mappings.append((source, STATIC/source.relative_to(output)))
    for source, target in mappings:
        exact_case = target.parent.is_dir() and target.name in {p.name for p in target.parent.iterdir()}
        if check:
            if not exact_case or not target.is_file() or source.read_bytes() != target.read_bytes():
                raise SystemExit('UI artifact drift: '+str(target.relative_to(ROOT)))
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists() and not exact_case:
                target.unlink()
            shutil.copy2(source, target)
    expected = {source.relative_to(output) for source in output.rglob('*') if source.is_file()}
    for name in ('src', 'chunks', 'vendor', 'images'):
        for base in ((STATIC, UI) if name == 'chunks' else (STATIC,)):
            root_dir = base/name
            if not root_dir.exists():continue
            for target in root_dir.rglob('*'):
                if target.is_file() and target.relative_to(base) not in expected:
                    if check:raise SystemExit('Unexpected generated UI file: '+str(target.relative_to(ROOT)))
                    target.unlink()
            if not check:
                for folder in sorted((p for p in root_dir.rglob('*') if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
                    try:folder.rmdir()
                    except OSError:pass


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--out', type=Path)
    args=parser.parse_args()
    if args.out:
        build(args.out.resolve())
        return
    with tempfile.TemporaryDirectory(prefix='campus-ui-build-') as folder:
        output=Path(folder)
        build(output)
        snapshots(output, args.check)
    print('UI source/artifacts verified' if args.check else 'UI compiled and offline snapshots synchronized')


if __name__=='__main__':main()
