#!/usr/bin/env python3
"""Upload the public package sources that Lean projects pin to the shared R2 cache.

Usage: lean-sources.py [--dry-run] LAKE_MANIFEST...

Run it on a machine that may fetch from GitHub. It adds objects and never
replaces or deletes one. Managed workspaces restore them through lean-cache.py.
"""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile

CACHE = runpy.run_path(str(Path(__file__).with_name('lean-cache.py')))
require = CACHE['require']


def pinned(manifests):
    pins = {}
    for path in manifests:
        for entry in json.loads(Path(path).read_bytes())['packages']:
            if entry['type'] != 'git':
                continue
            name, revision = CACHE['package_name'](entry), entry['rev']
            require(re.fullmatch('[0-9a-f]{40}', revision), f'{path}: unpinned Lake dependency {name}')
            require(re.fullmatch(r'https://github\.com/[\w.-]+/[\w.-]+', entry['url']), f'{path}: {name} is not an HTTPS GitHub package')
            pins.setdefault((name, revision), entry['url'])
    return pins


def anonymous(home):
    """An environment with no Git settings, saved logins or prompts, so only public source is readable."""
    return {'PATH': os.environ['PATH'], 'HOME': str(home), 'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_TERMINAL_PROMPT': '0', 'GIT_ALLOW_PROTOCOL': 'https'}


def pack_source(directory, url, revision):
    """Fetch one public commit and pack it."""
    def git(*args, **options):
        return subprocess.run(['git', '-C', str(directory), *args], env=anonymous(directory), check=True, **options)

    git('init', '--quiet')
    git('fetch', '--quiet', '--depth=1', '--no-tags', url, revision)
    pack = directory / 'source.pack'
    with pack.open('wb') as out:
        git('pack-objects', '--quiet', '--revs', '--stdout', input=f'{revision}\n'.encode(), stdout=out)
    return pack


def upload(storage, name, revision, url, temporary):
    key = CACHE['source_key'](name, revision)
    if storage.has(key):
        return 'already stored'
    pack = pack_source(temporary, url, revision)
    # Restore it the way a workspace will before anyone can depend on it.
    CACHE['unpack_source'](pack, temporary / 'check', url, revision, anonymous(temporary))
    with pack.open('rb') as stream:
        stored = storage.put_new(key, stream)
    return f'uploaded {pack.stat().st_size} bytes' if stored else 'already stored'


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--dry-run', action='store_true', help='list the pinned packages without contacting GitHub or R2')
    parser.add_argument('manifests', nargs='+', metavar='LAKE_MANIFEST')
    options = parser.parse_args()
    pins = pinned(options.manifests)
    if options.dry_run:
        for (name, revision), url in sorted(pins.items()):
            print(f'{name} {revision} {url}')
        return
    storage = CACHE['connect']()[0](CACHE['SOURCES_PREFIX'])
    with CACHE['storage_errors']():
        for (name, revision), url in sorted(pins.items()):
            with tempfile.TemporaryDirectory() as directory:
                print(f'{name} {revision}: {upload(storage, name, revision, url, Path(directory))}', flush=True)


if __name__ == '__main__':
    main()
