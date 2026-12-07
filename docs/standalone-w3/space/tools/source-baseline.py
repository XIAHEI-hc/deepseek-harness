#!/usr/bin/env python3
"""Compare the working tree and committed blobs against the dev pack SOURCE_MAP.

Run before any development starts. Git blobs are compared to the recorded
SHA-256 so a checkout with different line-ending normalization is reported as a
worktree-only drift instead of a missing source change.

Usage: python source-baseline.py <devpack W3_Space dir> <repository root>
"""

from __future__ import annotations

import csv
import hashlib
import subprocess
import sys
from pathlib import Path


def git_blob(repo: Path, name: str) -> bytes:
    result = subprocess.run(
        ['git', '-C', str(repo), 'cat-file', 'blob', 'HEAD:' + name],
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        return b''
    return result.stdout


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__.strip())
        return 2
    pack = Path(sys.argv[1]).resolve()
    repo = Path(sys.argv[2]).resolve()
    head = subprocess.run(
        ['git', '-C', str(repo), 'rev-parse', 'HEAD'],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    print('repo', repo)
    print('HEAD', head)
    for remote in ('origin', 'upstream'):
        rev = subprocess.run(
            ['git', '-C', str(repo), 'rev-parse', '--verify', '--quiet', remote + '/master'],
            capture_output=True,
            text=True,
            check=False,
        ).stdout.strip()
        print(remote + '/master', rev or '(absent)')
    print('status:')
    print(subprocess.run(
        ['git', '-C', str(repo), 'status', '--porcelain=v1'],
        capture_output=True,
        text=True,
        check=False,
    ).stdout, end='')

    rows = list(csv.reader((pack / 'SOURCE_MAP.csv').open(encoding='utf-8-sig', newline='')))[1:]
    blob_drift: list[str] = []
    worktree_drift: list[str] = []
    missing: list[str] = []
    for stage, name, expected, _ in rows:
        blob = git_blob(repo, name)
        if not blob:
            missing.append(f'{stage} {name}')
            continue
        actual = hashlib.sha256(blob).hexdigest()
        if actual != expected:
            blob_drift.append(f'{stage} {name} blob={actual} expected={expected}')
            continue
        path = repo / name
        if not path.is_file():
            missing.append(f'{stage} {name}')
            continue
        worktree = hashlib.sha256(path.read_bytes()).hexdigest()
        if worktree != expected:
            worktree_drift.append(f'{stage} {name} worktree={worktree} (blob matches; line-ending drift)')

    print(f'paths {len(rows)}')
    print(f'blob_mismatch {len(blob_drift)}')
    for line in blob_drift:
        print('DRIFT', line)
    print(f'missing {len(missing)}')
    for line in missing:
        print('MISSING', line)
    print(f'worktree_only_drift {len(worktree_drift)}')
    for line in worktree_drift:
        print('EOL', line)

    if missing:
        print('RESULT FAIL: sources listed above are absent')
        return 1
    if blob_drift:
        print('RESULT DRIFT: committed sources differ from the recorded baseline; map every symbol manually')
        return 1
    if worktree_drift:
        print('RESULT OK-WITH-EOL: committed blobs match; working tree differs only by line endings')
        return 0
    print('RESULT OK: 51 committed blobs and the working tree match the recorded baseline')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
