#!/usr/bin/env python3
"""从唯一 frontend/src 构建同源 UI；--check 在隔离临时目录校验零源码泄漏，默认输出到 frontend/dist 或 --out 指定目录。"""
import argparse
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / 'frontend'
DEFAULT_OUT = UI / 'dist'


def build(output):
    subprocess.run(
        ['node', str(UI / 'scripts/build.mjs'), '--out=' + str(output)],
        check=True,
        cwd=ROOT,
    )


def validate_output(output):
    # 禁止把原始 .vue/.ts/.js 前端源码拷贝进交付静态产物或公开目录（仅允许打包根脚本 ui.bundle.js、chunks 与样式模块）。
    forbidden_sources = (
        [
            p.relative_to(output).as_posix()
            for p in (output / 'src').rglob('*')
            if p.is_file() and p.suffix.lower() in {'.vue', '.ts', '.js', '.mjs', '.cjs'}
        ]
        if (output / 'src').exists()
        else []
    )
    if forbidden_sources:
        raise SystemExit(
            'Forbidden raw frontend source in UI build output: '
            + ', '.join(sorted(forbidden_sources)[:5])
        )
    if not (output / 'ui.bundle.js').is_file() or not (output / 'ui-build.json').is_file():
        raise SystemExit('Missing ui.bundle.js or ui-build.json in UI build output')
    themes_dir = output / 'src/styles/themes'
    if not themes_dir.is_dir() or not list(themes_dir.glob('*.css')):
        raise SystemExit('Missing minified lazy theme stylesheets under src/styles/themes/')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    if args.check:
        with tempfile.TemporaryDirectory(prefix='campus-ui-check-') as folder:
            output = Path(folder)
            build(output)
            validate_output(output)
        print('UI build verified (zero leaked sources, dist artifacts clean)')
        return
    output = args.out.resolve() if args.out else DEFAULT_OUT
    build(output)
    validate_output(output)
    print('UI compiled to ' + str(output))


if __name__ == '__main__':
    main()
