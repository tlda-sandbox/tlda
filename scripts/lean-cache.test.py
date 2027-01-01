import hashlib
from http.client import HTTPMessage
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


CACHE = runpy.run_path(str(Path(__file__).with_name('lean-cache.py')))


class Storage:
    def __init__(self):
        self.objects = {}
        self.writes = []
        self.reads = []
        self.lists = []

    def keys(self, prefix):
        self.lists.append(prefix)
        return sorted((key, hashlib.sha256(self.objects[key]).hexdigest()) for key in self.objects if key.startswith(prefix))

    def get(self, key):
        self.reads.append(key)
        if key not in self.objects:
            raise ValueError(f'Missing object {key}')
        return io.BytesIO(self.objects[key])

    def put_new(self, key, data):
        if key in self.objects:
            return False
        self.objects[key] = data if isinstance(data, bytes) else data.read()
        self.writes.append(key)
        return hashlib.sha256(self.objects[key]).hexdigest()

    def has(self, key):
        return key in self.objects


def make_output(cache, input_hash, content, package='Paper'):
    name = f"{hashlib.sha256(content).hexdigest()[:16]}.olean"
    artifact = cache / 'artifacts' / name
    artifact.parent.mkdir(parents=True, exist_ok=True)
    artifact.write_bytes(content)
    mapping = cache / 'outputs' / package / f'{input_hash}.json'
    mapping.parent.mkdir(parents=True, exist_ok=True)
    mapping.write_text(json.dumps({'schemaVersion': '2026-02-25', 'service': None, 'data': name}))
    return artifact, mapping


class LeanCacheTest(unittest.TestCase):
    def test_managed_build_requires_configuration_before_invoking_lake(self):
        with tempfile.TemporaryDirectory() as directory:
            launcher = Path(__file__).with_name('lean-cache.py').resolve()
            lake = Path(directory) / 'lake'
            lake.write_text('#!/bin/sh\nprintf "delegated: %s\\n" "$*"\n')
            lake.chmod(0o700)
            env = {'TLDA_REAL_LAKE': str(lake)}

            def run(*args, **config):
                return subprocess.run([sys.executable, str(launcher), *args], cwd=directory,
                                      env=env | config, capture_output=True, text=True)

            managed = {'TLDA_LEAN_CACHE_REQUIRED': '1'}
            missing = run('build', '--no-build', **managed)
            self.assertNotEqual(missing.returncode, 0)
            self.assertEqual(missing.stdout, '')
            self.assertIn('TLDA_LEAN_CACHE_BUCKET, AWS_ENDPOINT_URL_S3, R2_LEAN_KEY_ID, R2_LEAN_ACCESS_KEY',
                          missing.stderr)

            missing_credentials = run('build', '--no-build', **managed,
                                      TLDA_LEAN_CACHE_BUCKET='example', AWS_ENDPOINT_URL_S3='https://example.invalid')
            self.assertNotEqual(missing_credentials.returncode, 0)
            self.assertEqual(missing_credentials.stdout, '')
            self.assertIn('R2_LEAN_KEY_ID, R2_LEAN_ACCESS_KEY', missing_credentials.stderr)
            self.assertNotIn('TLDA_LEAN_CACHE_BUCKET', missing_credentials.stderr)

            for args, config in [(('build',), {}), (('--version',), managed), (('build', '--help'), managed)]:
                with self.subTest(args=args):
                    result = run(*args, **config)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, f"delegated: {' '.join(args)}\n")

    def source_fixture(self, root):
        """A package with history, its pinned commit, and that commit's pack."""
        upstream = root / 'upstream'
        git = lambda *args, **options: subprocess.run(
            ['git', '-C', str(upstream), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', *args],
            check=True, capture_output=True, **options).stdout
        upstream.mkdir()
        git('init', '--quiet')
        for text in ('old', 'pinned'):
            (upstream / 'Bounds.lean').write_text(f'-- {text}\n')
            git('add', '.')
            git('commit', '--quiet', '-m', text)
        revision = git('rev-parse', 'HEAD').decode().strip()
        pack = git('pack-objects', '--revs', '--stdout', '--shallow', input=f'--shallow {revision}\n{revision}\n'.encode())
        manifest = {'name': 'Paper', 'packages': [
            {'name': 'Bounds', 'type': 'git', 'rev': revision, 'url': 'https://github.com/example/bounds'}]}
        return manifest, revision, pack

    def test_sources_are_restored_at_the_pinned_commit_and_then_left_alone(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            manifest, revision, pack = self.source_fixture(root)
            storage = Storage()
            storage.objects[CACHE['source_key']('Bounds', revision)] = pack
            env = dict(os.environ, GIT_ALLOW_PROTOCOL='file')
            sdk = {'botocore': SimpleNamespace(),
                   'botocore.exceptions': SimpleNamespace(BotoCoreError=RuntimeError, ClientError=RuntimeError)}
            asked = []

            def storage_at(prefix):
                asked.append(prefix)
                return storage

            with patch.dict('sys.modules', sdk):
                CACHE['place_sources'](root, manifest, env, storage_at)
                CACHE['place_sources'](root, manifest, env, storage_at)
            self.assertEqual(asked, [CACHE['SOURCES_PREFIX']])
            placed = root / '.lake/packages/Bounds'
            self.assertEqual((placed / 'Bounds.lean').read_text(), '-- pinned\n')
            self.assertEqual(sorted(path.name for path in placed.parent.iterdir()), ['Bounds'])
            CACHE['check_git_dependencies'](root, manifest, env)
            url = subprocess.check_output(['git', '-C', str(placed), 'remote', 'get-url', 'origin'], text=True).strip()
            self.assertEqual(url, manifest['packages'][0]['url'])

            other = {**manifest, 'packages': [{**manifest['packages'][0], 'rev': 'b' * 40}]}
            with self.assertRaisesRegex(ValueError, f'Bounds is at {revision}.*expected {"b" * 40}'):
                CACHE['place_sources'](root, other, env, storage_at)

    def test_a_missing_or_damaged_source_stops_before_lake(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            manifest, revision, pack = self.source_fixture(root)
            sdk = {'botocore': SimpleNamespace(),
                   'botocore.exceptions': SimpleNamespace(BotoCoreError=RuntimeError, ClientError=RuntimeError)}
            env = dict(os.environ)
            storage = Storage()
            with patch.dict('sys.modules', sdk):
                with self.assertRaisesRegex(ValueError, f'Bounds at {revision}'):
                    CACHE['place_sources'](root, manifest, env, lambda prefix: storage)
                storage.objects[CACHE['source_key']('Bounds', revision)] = pack[:-30] + bytes(30)
                with self.assertRaises(subprocess.CalledProcessError):
                    CACHE['place_sources'](root, manifest, env, lambda prefix: storage)
            self.assertFalse((root / '.lake/packages/Bounds').exists())

    def test_every_managed_lake_command_is_kept_off_github(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            launcher = Path(__file__).with_name('lean-cache.py').resolve()
            lake = root / 'lake'
            lake.write_text('#!/bin/sh\nprintf "%s|%s\\n" "$GIT_ALLOW_PROTOCOL" "$*"\n')
            lake.chmod(0o700)

            def run(*args, **config):
                return subprocess.run([sys.executable, str(launcher), *args], cwd=root, capture_output=True, text=True,
                                      env={'TLDA_REAL_LAKE': str(lake), 'PATH': os.environ['PATH']} | config)

            managed = {'TLDA_LEAN_CACHE_REQUIRED': '1'}
            self.assertEqual(run('env', 'lean').stdout, '|env lean\n')
            self.assertEqual(run('update', **managed).stdout, 'file|update\n')
            (root / 'lake-manifest.json').write_text(json.dumps({'name': 'Paper', 'packages': [
                {'name': 'Bounds', 'type': 'git', 'rev': 'a' * 40, 'url': 'https://github.com/example/bounds'}]}))
            self.assertEqual(run('--version', **managed).stdout, 'file|--version\n')
            stopped = run('env', 'lean', **managed)
            self.assertNotEqual(stopped.returncode, 0)
            self.assertEqual(stopped.stdout, '')
            self.assertEqual(run('env', 'lean', TLDA_LEAN_SOURCES='github', **managed).stdout, '|env lean\n')

    def restore_project(self, root, manifest, location, storage, *, abi='test ABI', lake_build=None):
        root.mkdir(exist_ok=True)
        (root / 'lake-manifest.json').write_text(json.dumps(manifest))
        env = {'TLDA_LEAN_CACHE_BUCKET': 'example-bucket', 'AWS_ENDPOINT_URL_S3': 'https://example.invalid',
               'R2_LEAN_KEY_ID': 'unused', 'R2_LEAN_ACCESS_KEY': 'unused', 'TLDA_LEAN_CACHE_ABI': abi,
               'LAKE_CACHE_DIR': str(location)}
        sdk = {'boto3': SimpleNamespace(client=lambda *args, **kwargs: None),
               'botocore': SimpleNamespace(),
               'botocore.config': SimpleNamespace(Config=lambda **kwargs: None),
               'botocore.exceptions': SimpleNamespace(BotoCoreError=RuntimeError, ClientError=RuntimeError)}
        build = CACHE['build']
        with (patch.object(Path, 'cwd', return_value=root), patch.dict('os.environ', env, clear=True),
              patch.dict('sys.modules', sdk), patch.dict(build.__globals__,
                  {'R2': lambda *args: storage, 'check_git_dependencies': lambda *args, **kwargs: None}),
              patch('subprocess.check_output', return_value='test version'),
              patch('subprocess.run', side_effect=lake_build, return_value=SimpleNamespace(returncode=0)) as run):
            self.assertEqual(build('/tools/lake', ['build']), 0)
        return Path(run.call_args.kwargs['env']['LAKE_CACHE_DIR'])

    def test_restore_times_inventory_and_local_checks_separately(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            storage = Storage()
            manifest = {'name': 'Paper', 'packages': []}
            runtime = CACHE['key_hash'](['test version', 'test version', 'test ABI'])
            prefixes = CACHE['scopes_for'](manifest, 'Paper', runtime)
            make_output(root / 'producer', '0123456789abcdef', b'retained output')
            CACHE['publish'](storage, root / 'producer', prefixes, {}, root)
            now = 0

            def timed(fn, seconds):
                def run(*args, **kwargs):
                    nonlocal now
                    now += seconds
                    return fn(*args, **kwargs)
                return run

            with (patch('sys.stderr', new_callable=io.StringIO) as log,
                  patch.object(storage, 'keys', timed(storage.keys, 1.25)),
                  patch.dict(CACHE['build'].__globals__, {
                      'time': SimpleNamespace(monotonic=lambda: now),
                      'measure': timed(CACHE['measure'], 0.375),
                      'read_object': timed(CACHE['read_object'], 10),
                  })):
                self.restore_project(root / 'paper', manifest, root / 'cache', storage)
                self.restore_project(root / 'paper', manifest, root / 'cache', storage)
            self.assertEqual([line for line in log.getvalue().splitlines() if line.startswith('Lake cache restored')], [
                'Lake cache restored 2 of 2 files from 2 R2 objects (inventory 1.250s, local check 0.000s)',
                'Lake cache restored 0 of 2 files from 0 R2 objects (inventory 1.250s, local check 0.750s)',
            ])

    def test_second_project_restores_dependency_without_payload_gets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            storage = Storage()
            manifest = {'name': 'First', 'packages': [{'name': 'Bounds', 'type': 'git', 'rev': 'a' * 40}]}
            runtime = CACHE['key_hash'](['test version', 'test version', 'test ABI'])
            prefixes = CACHE['scopes_for'](manifest, 'First', runtime)
            producer, transfer, location = (root / name for name in ('producer', 'transfer', 'cache'))
            transfer.mkdir()
            content = b'compiled dependency\n' * 4096
            artifact, mapping = make_output(producer, '0123456789abcdef', content, 'Bounds')
            private, _ = make_output(producer, 'fedcba9876543210', b'first project only', 'First')
            CACHE['publish'](storage, producer, prefixes, {}, transfer)
            storage.reads.clear()
            left = self.restore_project(root / 'left', manifest, location, storage)
            self.assertEqual(sum(key.startswith('objects/') for key in storage.reads), 4)
            storage.reads.clear()
            right = self.restore_project(root / 'right', {**manifest, 'name': 'Second'}, location, storage)
            self.assertEqual([key for key in storage.reads if key.startswith('objects/')], [])
            self.assertFalse((right / private.relative_to(producer)).exists())
            for source in (artifact, mapping):
                relative = source.relative_to(producer)
                first, second = left / relative, right / relative
                self.assertFalse(first.samefile(second))
                self.assertEqual(second.read_bytes(), source.read_bytes())
                first.chmod(0o600)
                first.write_bytes(b'changed by Lake')
                self.assertEqual(second.read_bytes(), source.read_bytes())

    def test_published_dependency_is_reused_and_restore_scratch_is_released(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            scratch, location = root / 'scratch', root / 'cache'
            scratch.mkdir()
            storage = Storage()
            manifest = {'name': 'First', 'packages': [{'name': 'Bounds', 'type': 'git', 'rev': 'a' * 40}]}

            def lake_build(args, *, env):
                self.assertEqual(list(scratch.iterdir()), [])
                cache = Path(env['LAKE_CACHE_DIR'])
                make_output(cache, '0123456789abcdef', b'fresh dependency', 'Bounds')
                make_output(cache, 'fedcba9876543210', b'root-only result', 'First')
                return SimpleNamespace(returncode=0)

            with patch.object(tempfile, 'tempdir', str(scratch)):
                left = self.restore_project(root / 'left', manifest, location, storage, lake_build=lake_build)
            self.assertEqual(sum(key.startswith('objects/') for key in storage.reads), 4)
            pool = location / '.r2-dependency-objects'
            self.assertEqual(len(list(pool.iterdir())), 2)
            storage.reads.clear()
            right = self.restore_project(root / 'right', {**manifest, 'name': 'Second'}, location, storage)
            self.assertEqual([key for key in storage.reads if key.startswith('objects/')], [])
            mapping = Path('outputs/Bounds/0123456789abcdef.json')
            self.assertEqual((right / mapping).read_bytes(), (left / mapping).read_bytes())
            self.assertFalse((right / 'outputs/First').exists())

    def test_dependency_reuse_requires_the_requesting_pin_runtime_and_path_inputs(self):
        for change in ('git pin', 'runtime', 'path inputs'):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                storage = Storage()
                old = {'name': 'Bounds', 'type': 'git', 'rev': 'a' * 40}
                if change == 'path inputs':
                    old = {'name': 'Bounds', 'type': 'path', 'dir': 'library'}
                    for name in ('first', 'second'):
                        library = root / name / 'library'
                        library.mkdir(parents=True)
                        (library / 'Proof.lean').write_text(f'-- {name}\n')
                new = {**old, 'rev': 'b' * 40} if change == 'git pin' else old
                next_abi = 'other ABI' if change == 'runtime' else 'test ABI'
                first = {'name': 'First', 'packages': [old]}
                second = {'name': 'Second', 'packages': [new]}
                producer, transfer, location = (root / name for name in ('producer', 'transfer', 'cache'))
                transfer.mkdir()
                make_output(producer, '0123456789abcdef', b'identical payload, different scope', 'Bounds')
                for manifest, abi in ((first, 'test ABI'), (second, next_abi)):
                    runtime = CACHE['key_hash'](['test version', 'test version', abi])
                    prefixes = CACHE['scopes_for'](manifest, manifest['name'], runtime)
                    CACHE['publish'](storage, producer, prefixes, {}, transfer)
                self.restore_project(root / 'first', first, location, storage)
                storage.reads.clear()
                self.restore_project(root / 'second', second, location, storage, abi=next_abi)
                self.assertEqual(sum(key.startswith('objects/') for key in storage.reads), 2)

    def test_dependency_restore_refetches_corruption_and_requires_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            storage = Storage()
            manifest = {'name': 'First', 'packages': [{'name': 'Bounds', 'type': 'git', 'rev': 'a' * 40}]}
            runtime = CACHE['key_hash'](['test version', 'test version', 'test ABI'])
            prefixes = CACHE['scopes_for'](manifest, 'First', runtime)
            producer, transfer, location = (root / name for name in ('producer', 'transfer', 'cache'))
            transfer.mkdir()
            artifact, mapping = make_output(producer, '0123456789abcdef', b'initial dependency', 'Bounds')
            CACHE['publish'](storage, producer, prefixes, {}, transfer)
            self.restore_project(root / 'first', manifest, location, storage)
            digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
            shared, = (location / '.r2-dependency-objects').glob('*-' + digest)
            shared.chmod(0o600)
            shared.write_bytes(b'X' * artifact.stat().st_size)
            changed, changed_map = make_output(producer, 'fedcba9876543210', b'changed dependency', 'Bounds')
            CACHE['publish'](storage, producer, prefixes, {}, transfer)
            storage.reads.clear()
            second = self.restore_project(root / 'second', {**manifest, 'name': 'Second'}, location, storage)
            expected = [artifact, changed, changed_map]
            self.assertEqual(set(key for key in storage.reads if key.startswith('objects/')),
                             {'objects/' + hashlib.sha256(path.read_bytes()).hexdigest() for path in expected})
            self.assertEqual((second / artifact.relative_to(producer)).read_bytes(), artifact.read_bytes())
            self.assertEqual(shared.read_bytes(), artifact.read_bytes())

            shared.unlink()
            shared.symlink_to(artifact)
            with self.assertRaisesRegex(ValueError, 'Unsafe dependency cache object'):
                self.restore_project(root / 'linked', {**manifest, 'name': 'Linked'}, location, storage)
            shared.unlink()
            del storage.objects[prefixes['Bounds'] + mapping.name]
            storage.reads.clear()
            third = self.restore_project(root / 'third', {**manifest, 'name': 'Third'}, location, storage)
            self.assertEqual([key for key in storage.reads if key.startswith('objects/')], [])
            self.assertFalse((third / artifact.relative_to(producer)).exists())
            self.assertTrue((third / changed.relative_to(producer)).is_file())

    def test_dependency_snapshot_rejects_an_in_place_change_while_copying(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            original, snapshot = root / 'cached-object', root / 'snapshot'
            original.write_bytes(b'A' * 65536 + b'B' * 65536)
            expected = CACHE['measure'](original)
            copy = shutil.copyfileobj

            def changed_copy(source, target):
                with original.open('r+b') as stream:
                    stream.seek(65536)
                    stream.write(b'C' * 65536)
                copy(source, target)

            with patch('shutil.copyfileobj', side_effect=changed_copy):
                self.assertFalse(CACHE['snapshot_object'](original, snapshot, expected))
            self.assertEqual(snapshot.stat().st_size, expected['size'])

    def test_no_build_restores_without_publishing_new_local_mappings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            manifest = {'name': 'Paper', 'packages': []}
            (root / 'lake-manifest.json').write_text(json.dumps(manifest))
            storage = Storage()
            runtime = CACHE['key_hash'](['test version', 'test version', 'test ABI'])
            prefixes = CACHE['scopes_for'](manifest, 'Paper', runtime)
            producer, transfer, alias = root / 'producer', root / 'transfer', root / 'tmp-alias'
            transfer.mkdir()
            alias.symlink_to(transfer, target_is_directory=True)
            artifact, _ = make_output(producer, '0123456789abcdef', b'retained output')
            CACHE['publish'](storage, producer, prefixes, {}, transfer)
            storage.writes.clear()
            storage.reads.clear()

            def lake_build(args, *, env):
                cache = Path(env['LAKE_CACHE_DIR'])
                self.assertEqual((cache / artifact.relative_to(producer)).read_bytes(), artifact.read_bytes())
                make_output(cache, 'fedcba9876543210', b'new mapping from a local trace')
                return SimpleNamespace(returncode=0)

            env = {'TLDA_LEAN_CACHE_BUCKET': 'example-bucket', 'AWS_ENDPOINT_URL_S3': 'https://example.invalid',
                   'R2_LEAN_KEY_ID': 'unused', 'R2_LEAN_ACCESS_KEY': 'unused', 'TLDA_LEAN_CACHE_ABI': 'test ABI',
                   'LAKE_CACHE_DIR': str(root / 'cache')}
            sdk = {'boto3': SimpleNamespace(client=lambda *args, **kwargs: None),
                   'botocore': SimpleNamespace(),
                   'botocore.config': SimpleNamespace(Config=lambda **kwargs: None),
                   'botocore.exceptions': SimpleNamespace(BotoCoreError=RuntimeError, ClientError=RuntimeError)}
            build = CACHE['build']
            with (patch.object(Path, 'cwd', return_value=root), patch.object(tempfile, 'tempdir', str(alias)),
                  patch.dict('os.environ', env, clear=True),
                  patch.dict('sys.modules', sdk), patch.dict(build.__globals__, {'R2': lambda *args: storage}),
                  patch('subprocess.check_output', return_value='test version'),
                  patch('subprocess.run', side_effect=lake_build)):
                self.assertEqual(build('/tools/lake', ['build', '--no-build']), 0)
                self.assertTrue(storage.reads)
                self.assertEqual(storage.writes, [])
                self.assertEqual(build('/tools/lake', ['build']), 0)
                self.assertEqual(len(storage.writes), 3)

    def test_path_package_finds_mappings_published_by_its_root_after_an_edit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            library = root / 'library'
            library.mkdir()
            source = library / 'Changed.lean'
            source.write_text('def changed := 1\n')
            (library / 'Stable.lean').write_text('def stable := 2\n')
            root_manifest = {'name': 'Bounds', 'packages': []}
            downstream = {'name': 'Paper', 'packages': [{'name': 'Bounds', 'type': 'path', 'dir': 'library'}]}
            root_prefixes = CACHE['scopes_for'](root_manifest, 'Bounds', 'runtime')
            downstream_prefixes = CACHE['scopes_for'](downstream, 'Paper', 'runtime')
            self.assertEqual(root_prefixes['Bounds'], downstream_prefixes['Bounds'])
            self.assertNotEqual(root_prefixes, CACHE['scopes_for'](root_manifest, 'private-bounds', 'runtime'))
            inputs_before = CACHE['path_dependency_inputs'](root, downstream)

            producer, consumer, transfer = (root / name for name in ('producer', 'consumer', 'transfer'))
            transfer.mkdir()
            _, stable = make_output(producer, '0123456789abcdef', b'unchanged module', 'Bounds')
            storage = Storage()
            CACHE['publish'](storage, producer, root_prefixes, {}, transfer)

            source.write_text('def changed := 3\n')
            self.assertNotEqual(CACHE['path_dependency_inputs'](root, downstream), inputs_before)
            after_edit = CACHE['scopes_for'](downstream, 'Paper', 'runtime')
            self.assertEqual(after_edit, downstream_prefixes)
            inventory = CACHE['inventory'](storage, after_edit, consumer)
            CACHE['restore'](storage, consumer, inventory, transfer)
            self.assertEqual((consumer / stable.relative_to(producer)).read_bytes(), stable.read_bytes())

    def test_pilot_sized_warm_inventory_lists_without_getting_objects(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            producer, consumer, transfer = (root / name for name in ('producer', 'consumer', 'transfer'))
            transfer.mkdir()
            storage = Storage()
            prefixes = {'Paper': 'outputs/runtime/scope/'}
            for number in range(46):
                make_output(producer, f'{number:016x}', f'artifact bytes {number}'.encode())
            CACHE['publish'](storage, producer, prefixes, {}, transfer)
            files = CACHE['inventory'](storage, prefixes, consumer)
            self.assertEqual(sum(path.startswith('outputs/') for path in files), 46)
            CACHE['restore'](storage, consumer, files, transfer)
            storage.reads.clear()
            storage.lists.clear()
            self.assertEqual(CACHE['inventory'](storage, prefixes, consumer), files)
            self.assertEqual(storage.lists, [prefixes['Paper']])
            self.assertEqual(storage.reads, [])

    def test_fresh_restore_warm_noop_and_incremental_write(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            producer, consumer, temporary = (root / name for name in ('producer', 'consumer', 'transfer'))
            temporary.mkdir()
            prefixes = {'Paper': 'outputs/runtime/scope/'}
            storage = Storage()
            _, first = make_output(producer, '0123456789abcdef', b'compiled first')
            CACHE['publish'](storage, producer, prefixes, {}, temporary)
            self.assertEqual(len(storage.writes), 3)
            self.assertEqual(storage.writes[-1], prefixes['Paper'] + first.name)
            inventory = CACHE['inventory'](storage, prefixes, consumer)
            CACHE['restore'](storage, consumer, inventory, temporary)
            self.assertEqual((consumer / first.relative_to(producer)).read_bytes(), first.read_bytes())
            storage.writes.clear()
            storage.reads.clear()
            self.assertEqual(CACHE['inventory'](storage, prefixes, consumer), inventory)
            CACHE['publish'](storage, consumer, prefixes, inventory, temporary)
            self.assertEqual(storage.writes, [])
            self.assertEqual(storage.reads, [])
            _, second = make_output(consumer, 'fedcba9876543210', b'compiled next')
            CACHE['publish'](storage, consumer, prefixes, inventory, temporary)
            self.assertEqual(len(storage.writes), 3)
            self.assertEqual(storage.writes[-1], prefixes['Paper'] + second.name)

            first_meta = json.loads(storage.objects[prefixes['Paper'] + first.name])
            artifact = next(iter(first_meta['artifacts'].values()))
            remote = CACHE['object_key'](artifact)
            original = storage.objects.pop(remote)
            with self.assertRaisesRegex(ValueError, 'Missing object'):
                CACHE['restore'](storage, root / 'missing', CACHE['inventory'](storage, prefixes, root / 'missing'), temporary)
            storage.objects[remote] = b'X' * len(original)
            with self.assertRaisesRegex(ValueError, 'failed length or SHA-256'):
                CACHE['restore'](storage, root / 'corrupt', CACHE['inventory'](storage, prefixes, root / 'corrupt'), temporary)

    def test_same_mapping_is_idempotent_and_a_conflicting_writer_cannot_replace_it(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            temporary = root / 'transfer'
            temporary.mkdir()
            prefixes = {'Paper': 'outputs/runtime/scope/'}
            storage = Storage()
            cache = root / 'cache'
            _, mapping = make_output(cache, '0123456789abcdef', b'first publisher')
            CACHE['publish'](storage, cache, prefixes, {}, temporary)
            before = dict(storage.objects)
            CACHE['publish'](storage, cache, prefixes, {}, temporary)
            self.assertEqual(before, storage.objects)
            other = root / 'other'
            make_output(other, '0123456789abcdef', b'conflicting publisher')
            with self.assertRaisesRegex(ValueError, 'Conflicting immutable Lean cache mapping'):
                CACHE['publish'](storage, other, prefixes, {}, temporary)
            key = prefixes['Paper'] + mapping.name
            self.assertEqual(before[key], storage.objects[key])
            inventory = CACHE['inventory'](storage, prefixes, other)
            with self.assertRaisesRegex(ValueError, 'Local Lake mapping differs'):
                CACHE['publish'](storage, other, prefixes, inventory, temporary)

    def test_dependency_scopes_share_matching_pins_and_keep_papers_separate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            manifest = {'name': 'Paper', 'packages': [
                {'name': 'Mathlib', 'type': 'git', 'rev': 'a' * 40},
                {'name': 'Bounds', 'type': 'path', 'dir': 'library'},
            ]}
            one = CACHE['scopes_for'](manifest, 'one', 'runtime')
            two = CACHE['scopes_for'](manifest, 'two', 'runtime')
            self.assertEqual(one['Bounds'], two['Bounds'])
            self.assertEqual(one['Mathlib'], two['Mathlib'])
            self.assertNotEqual(one['Paper'], two['Paper'])
            location = root / 'cache'
            old = CACHE['cache_directory'](location, 'https://example.invalid', 'bucket', 'prefix', one)
            leftover = old / 'outputs/Mathlib/0123456789abcdef.json'
            leftover.parent.mkdir(parents=True)
            leftover.write_text('unpublished previous pin')
            manifest['packages'][0]['rev'] = 'b' * 40
            new_scope = CACHE['scopes_for'](manifest, 'one', 'runtime')
            new = CACHE['cache_directory'](location, 'https://example.invalid', 'bucket', 'prefix', new_scope)
            self.assertNotEqual(one['Mathlib'], new_scope['Mathlib'])
            self.assertFalse((new / leftover.relative_to(old)).exists())
            self.assertTrue(leftover.exists())

    def test_docs_manifest_uses_native_package_names_and_the_parent_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            docs = root / 'docbuild'
            docs.mkdir()
            parent = {'name': 'Library', 'packages': [], 'packagesDir': '.lake/packages'}
            (root / 'lake-manifest.json').write_text(json.dumps(parent))
            pin = 'a' * 40
            dep = {'name': '«doc-gen4»', 'type': 'git', 'rev': pin}
            manifest = {'name': 'docbuild', 'packagesDir': '../.lake/packages', 'packages': [
                {'name': 'Library', 'type': 'path', 'dir': '../', 'copy': False}, dep]}
            native = CACHE['scopes_for'](manifest, 'docbuild', 'runtime')
            plain = CACHE['scopes_for']({'name': 'Library', 'packages': [dict(dep, name='doc-gen4')]},
                                        'Library', 'runtime')
            self.assertEqual(native['Library'], plain['Library'])
            self.assertEqual(native['doc-gen4'], plain['doc-gen4'])
            self.assertEqual(set(CACHE['path_dependency_inputs'](docs, manifest)), {'Library'})
            checkout = root / '.lake/packages/doc-gen4'
            checkout.mkdir(parents=True)
            with patch('subprocess.check_output', side_effect=[f'{checkout}\n{pin}\n', '']) as git:
                CACHE['check_git_dependencies'](docs, manifest, {})
                self.assertEqual(git.call_args_list[0].args[0][2], str(checkout))
            with patch('subprocess.check_output', return_value=f'{checkout}\n{"b" * 40}\n'):
                with self.assertRaisesRegex(ValueError, 'expected ' + pin):
                    CACHE['check_git_dependencies'](docs, manifest, {})
            checkout.rmdir()
            checkout.symlink_to(docs)
            with self.assertRaisesRegex(ValueError, 'Unsafe shared'):
                CACHE['check_git_dependencies'](docs, manifest, {}, allow_missing=True)

    def test_escaped_package_names_still_reject_unsafe_and_duplicate_paths(self):
        for name in ['«../other»', '«/absolute»', '«..»', '«»', '«open', 'close»', '««double»»', '«Library»']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                CACHE['scopes_for']({'name': 'Library', 'packages': [
                    {'name': name, 'type': 'git', 'rev': 'a' * 40}]}, 'Library', 'runtime')

    def test_shared_packages_require_the_declared_parent_and_its_own_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve()
            docs = parent / 'docs'
            docs.mkdir()
            (parent / 'lake-manifest.json').write_text(json.dumps({'name': 'Library'}))
            dep = {'name': 'Library', 'type': 'path', 'dir': '../'}
            shared = '../.lake/packages'
            for path, dependencies in [(shared, []), (shared, [dict(dep, copy=True)]),
                                       (shared, [dict(dep, name='Other')]), ('../../.lake/packages', [dep]),
                                       ('../other/packages', [dep]), ('/absolute', [dep])]:
                with self.subTest(path=path, dependencies=dependencies), self.assertRaises(ValueError):
                    CACHE['packages_directory'](docs, {'packagesDir': path, 'packages': dependencies})
            (parent / '.lake').symlink_to(docs)
            with self.assertRaisesRegex(ValueError, 'Unsafe cache path'):
                CACHE['packages_directory'](docs, {'packagesDir': shared, 'packages': [dep]})

    def test_create_only_header_is_sent_once_when_two_prefixes_share_a_client(self):
        handlers = []
        register = lambda event, handler: handlers.append((event, handler))
        client = SimpleNamespace(meta=SimpleNamespace(events=SimpleNamespace(register=register)))
        for prefix in ('lake-v1', 'lake-sources-v1'):
            CACHE['R2'](client, 'example-bucket', prefix, ValueError)
        # Like the SDK's headers, assigning to an HTTPMessage appends.
        request = SimpleNamespace(headers=HTTPMessage())
        for event, handler in handlers:
            self.assertEqual(event, 'before-sign.s3.PutObject')
            handler(request)
        self.assertEqual(request.headers.items(), [('If-None-Match', '*')])

    def test_mathlib_upstream_fetch_requires_a_no_build_miss(self):
        manifest = {'packages': [{'name': 'mathlib'}]}
        root = Path('/absent-paper')
        check = ['/tools/lake', 'build', '--no-build', 'mathlib/+Mathlib:olean']
        fetch = ['/tools/lake', 'exe', 'cache', 'get']
        for status, calls in [(0, [check]), (3, [check, fetch])]:
            with patch('subprocess.run', return_value=SimpleNamespace(returncode=status)) as run:
                CACHE['hydrate_mathlib']('/tools/lake', root, manifest, ['build'], {})
                self.assertEqual([call.args[0] for call in run.call_args_list], calls)
        with patch('subprocess.run') as run:
            CACHE['hydrate_mathlib']('/tools/lake', root, manifest, ['build', '--no-build'], {})
            run.assert_not_called()

    def test_build_restores_old_mathlib_maps_without_republishing_upstream(self):
        def git_dependency(name, url):
            return {'name': name, 'type': 'git', 'rev': 'a' * 40, 'url': url}

        cases = [
            ('public HTTPS dependency', 'Paper',
             [git_dependency('mathlib', 'https://github.com/leanprover-community/mathlib4.git')], False),
            ('public SSH dependency', 'Paper',
             [git_dependency('mathlib', 'git@github.com:leanprover-community/mathlib4.git')], False),
            ('private fork', 'Paper',
             [git_dependency('mathlib', 'https://github.com/example/mathlib4.git')], True),
            ('local path dependency', 'Paper', [{'name': 'mathlib', 'type': 'path', 'dir': 'mathlib'}], True),
            ('standalone root', 'mathlib', [], True),
        ]
        sdk = {'boto3': SimpleNamespace(client=lambda *args, **kwargs: None),
               'botocore': SimpleNamespace(),
               'botocore.config': SimpleNamespace(Config=lambda **kwargs: None),
               'botocore.exceptions': SimpleNamespace(BotoCoreError=RuntimeError, ClientError=RuntimeError)}
        for case, project, dependencies, publishes_mathlib in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                manifest = {'name': project, 'packages': [*dependencies,
                    {'name': 'Bounds', 'type': 'path', 'dir': 'bounds'},
                    git_dependency('Tooling', 'https://github.com/example/tooling.git')]}
                (root / 'lake-manifest.json').write_text(json.dumps(manifest))
                for item in manifest['packages']:
                    if item['type'] == 'path':
                        dependency = root / item['dir']
                        dependency.mkdir()
                        (dependency / 'lakefile.toml').write_text(f'name = "{item["name"]}"\n')
                storage = Storage()
                runtime = CACHE['key_hash'](['test version', 'test version', 'test ABI'])
                prefixes = CACHE['scopes_for'](manifest, project, runtime)
                producer, transfer = root / 'producer', root / 'transfer'
                transfer.mkdir()
                old_artifact, old_mapping = make_output(producer, '0123456789abcdef', b'retained mathlib', 'mathlib')
                CACHE['publish'](storage, producer, prefixes, {}, transfer)
                old_key = prefixes['mathlib'] + old_mapping.name
                retained = storage.objects[old_key]
                storage.writes.clear()

                def lake_build(args, *, env):
                    cache = Path(env['LAKE_CACHE_DIR'])
                    self.assertEqual((cache / old_artifact.relative_to(producer)).read_bytes(), old_artifact.read_bytes())
                    if args == ['/tools/lake', 'build']:
                        for package in prefixes:
                            make_output(cache, 'fedcba9876543210', f'warm output for {package}'.encode(), package)
                    return SimpleNamespace(returncode=0)

                env = {'TLDA_LEAN_CACHE_BUCKET': 'example-bucket', 'AWS_ENDPOINT_URL_S3': 'https://example.invalid',
                       'R2_LEAN_KEY_ID': 'unused', 'R2_LEAN_ACCESS_KEY': 'unused', 'TLDA_LEAN_CACHE_ABI': 'test ABI',
                       'LAKE_CACHE_DIR': str(root / 'cache')}
                build = CACHE['build']
                with (patch.object(Path, 'cwd', return_value=root), patch.dict('os.environ', env, clear=True),
                      patch.dict('sys.modules', sdk), patch.dict(build.__globals__,
                          {'R2': lambda *args: storage, 'check_git_dependencies': lambda *args, **kwargs: None}),
                      patch('subprocess.check_output', return_value='test version'),
                      patch('subprocess.run', side_effect=lake_build) as run):
                    self.assertEqual(build('/tools/lake', ['build']), 0)
                commands = [['/tools/lake', 'build']]
                if dependencies:
                    commands.insert(0, ['/tools/lake', 'build', '--no-build', 'mathlib/+Mathlib:olean'])
                self.assertEqual([call.args[0] for call in run.call_args_list], commands)
                self.assertEqual(storage.objects[old_key], retained)
                expected = set(prefixes) if publishes_mathlib else set(prefixes) - {'mathlib'}
                self.assertEqual({key for key in storage.writes if key.startswith('outputs/')},
                                 {prefixes[package] + 'fedcba9876543210.json' for package in expected})

    def test_prune_evicts_stale_readonly_caches_while_preserving_active_locked_and_shared_pool(self):
        with tempfile.TemporaryDirectory() as directory:
            location = Path(directory).resolve() / 'tlda-lean'
            location.mkdir(parents=True)
            now = 1_800_000_000.0

            def set_tree_mtime(root_dir, mtime):
                for dirpath, _dirnames, filenames in os.walk(root_dir, topdown=False, followlinks=False):
                    for filename in filenames:
                        os.utime(os.path.join(dirpath, filename), (mtime, mtime))
                    os.utime(dirpath, (mtime, mtime))

            def make_hash_cache(char, payload, age_days, *, readonly=False):
                name = char * 64
                entry = location / name
                artifact, _mapping = make_output(entry, '0123456789abcdef', payload)
                stamp = entry / '.last-used'
                stamp.write_bytes(b'')
                mtime = now - age_days * 86400.0
                set_tree_mtime(entry, mtime)
                if readonly:
                    artifact.chmod(0o400)
                return entry

            active = make_hash_cache('a', b'A' * 2048, age_days=30, readonly=True)
            locked = make_hash_cache('b', b'B' * 2048, age_days=25, readonly=True)
            lake_locked = make_hash_cache('0', b'L' * 2048, age_days=25, readonly=True)
            expired = make_hash_cache('c', b'C' * 2048, age_days=10, readonly=True)
            lru_oldest = make_hash_cache('d', b'D' * 4096, age_days=3, readonly=True)
            lru_recent = make_hash_cache('e', b'E' * 1024, age_days=1, readonly=True)

            pool = location / '.r2-dependency-objects'
            pool.mkdir()
            pool_object = pool / ('1' * 64 + '-' + '2' * 64)
            pool_object.write_bytes(b'shared mathlib olean')
            pool_object.chmod(0o400)

            non_hex = location / 'custom-scratch-dir'
            non_hex.mkdir()
            (non_hex / 'keep.txt').write_text('keep\n')

            outside = Path(directory).resolve() / 'outside-target'
            outside.mkdir()
            symlink_hex = location / ('f' * 64)
            symlink_hex.symlink_to(outside)

            ext_lock = CACHE['external_lock_path'](location, locked.name, create_dir=True)
            inner_lake_lock = lake_locked / 'lake.lock'
            inner_lake_lock.write_bytes(b'')
            os.utime(inner_lake_lock, (now - 25 * 86400.0, now - 25 * 86400.0))
            os.utime(lake_locked, (now - 25 * 86400.0, now - 25 * 86400.0))

            import io
            log = io.StringIO()
            # Hold real cross-process shared locks (both external per-key lock and
            # an inner Lake *.lock file) in child Python processes so fcntl.flock
            # contention is exercised genuinely across OS file tables.
            lock_script = (
                'import fcntl, sys\n'
                'f = open(sys.argv[1], "a+b")\n'
                'fcntl.flock(f.fileno(), fcntl.LOCK_SH)\n'
                'sys.stdout.write("locked\\n")\n'
                'sys.stdout.flush()\n'
                'sys.stdin.readline()\n'
            )
            ext_holder = subprocess.Popen(
                [sys.executable, '-c', lock_script, str(ext_lock)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            )
            inner_holder = subprocess.Popen(
                [sys.executable, '-c', lock_script, str(inner_lake_lock)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            )
            try:
                self.assertEqual(ext_holder.stdout.readline().strip(), 'locked')
                self.assertEqual(inner_holder.stdout.readline().strip(), 'locked')
                result = CACHE['prune_cache_directories'](
                    location,
                    active_cache=active,
                    max_age_days=7.0,
                    max_dirs=4,
                    max_bytes=10 * 1024 * 1024,
                    min_age_seconds=3600.0,
                    now=now,
                    stream=log,
                )
            finally:
                for holder in (ext_holder, inner_holder):
                    holder.stdin.write('release\n')
                    holder.stdin.flush()
                    holder.communicate(timeout=5)

            # Active + 2 locked = 3 pinned dirs; max_dirs=4 leaves room for 1 kept
            # candidate (lru_recent). Both `expired` (TTL) and `lru_oldest` (max_dirs)
            # are evicted, including their 0o400 read-only artifact files.
            self.assertEqual(set(result['evicted']), {expired.name, lru_oldest.name})
            self.assertEqual(set(result['skipped_locked']), {locked.name, lake_locked.name})
            self.assertGreater(result['reclaimed_bytes'], 6000)
            self.assertIn('pruned 2 stale cache directories', log.getvalue())
            self.assertTrue(active.is_dir())
            self.assertTrue(locked.is_dir())
            self.assertTrue(lake_locked.is_dir())
            self.assertTrue(lru_recent.is_dir())
            self.assertFalse(expired.exists())
            self.assertFalse(lru_oldest.exists())
            self.assertTrue(pool_object.is_file())
            self.assertTrue((non_hex / 'keep.txt').is_file())
            self.assertTrue(symlink_hex.is_symlink())
            self.assertTrue(outside.is_dir())

    def test_prune_lock_then_builder_startup_race_uses_external_lock(self):
        """Opposite-order cross-process race: cleanup holds LOCK_EX while a builder
        waits for LOCK_SH, cleanup unlinks the directory, and the builder then
        recreates and stamps it under its still-valid external lock."""
        import fcntl
        import select

        with tempfile.TemporaryDirectory() as directory:
            location = Path(directory).resolve() / 'tlda-lean'
            location.mkdir(parents=True)
            key = 'a' * 64
            entry = location / key
            make_output(entry, '0123456789abcdef', b'stale payload')
            ext_lock = CACHE['external_lock_path'](location, key, create_dir=True)

            # Cleanup takes exclusive lock on the stable external lock file first.
            cleanup_fd = os.open(ext_lock, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(cleanup_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                launcher = str(Path(__file__).with_name('lean-cache.py').resolve())
                builder_script = (
                    'import fcntl, pathlib, runpy, sys\n'
                    'cache_mod = runpy.run_path(sys.argv[1])\n'
                    'target = pathlib.Path(sys.argv[2])\n'
                    # Probe the actual builder descriptor before the blocking call.
                    'flock = fcntl.flock\n'
                    'def observe(fd, operation):\n'
                    '    assert operation == fcntl.LOCK_SH\n'
                    '    try:\n'
                    '        flock(fd, operation | fcntl.LOCK_NB)\n'
                    '    except BlockingIOError:\n'
                    '        print("contended", flush=True)\n'
                    '    else:\n'
                    '        raise AssertionError("builder bypassed the cleanup lock")\n'
                    '    flock(fd, operation)\n'
                    'fcntl.flock = observe\n'
                    'with cache_mod["active_cache_lock"](target):\n'
                    '    print("acquired", flush=True)\n'
                    '    sys.stdin.readline()\n'
                )
                builder = self.enterContext(subprocess.Popen(
                    [sys.executable, '-c', builder_script, launcher, str(entry)],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                ))
                self.addCleanup(builder.kill)

                def expect_builder(state):
                    ready, _, _ = select.select([builder.stdout], [], [], 30)
                    self.assertTrue(ready, f'timed out waiting for builder to report {state}')
                    line = builder.stdout.readline()
                    if not line:
                        self.fail(f'builder exited before {state}: {builder.stderr.read()}')
                    self.assertEqual(line.strip(), state)

                expect_builder('contended')

                # Cleanup removes the directory while holding LOCK_EX on the
                # external lock file (never unlinking the external lock itself).
                CACHE['rmtree_readonly'](entry)
                self.assertFalse(entry.exists())
                self.assertTrue(ext_lock.is_file())
            finally:
                os.close(cleanup_fd)

            try:
                # Builder must wake up with a valid LOCK_SH on the live external
                # lock inode, recreate `entry`, and write `.last-used` cleanly.
                expect_builder('acquired')
                self.assertTrue(entry.is_dir())
                self.assertTrue((entry / '.last-used').is_file())

                # A second cleanup while the builder holds LOCK_SH must see the
                # lock and spare the recreated directory even under zero limits.
                second_prune = CACHE['prune_cache_directories'](
                    location,
                    max_age_days=0.0,
                    max_dirs=0,
                    max_bytes=0,
                    min_age_seconds=0.0,
                    stream=None,
                )
                self.assertEqual(second_prune['evicted'], [])
                self.assertEqual(second_prune['skipped_locked'], [key])
                self.assertTrue(entry.is_dir())
            finally:
                _out, err = builder.communicate(input='release\n', timeout=5)
                self.assertEqual(builder.returncode, 0, err)

    def test_prune_rollout_defaults_off_and_protects_unlocked_recent_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            location = Path(directory).resolve() / 'tlda-lean'
            location.mkdir(parents=True)
            now = 1_800_000_000.0

            def set_tree_mtime(root_dir, mtime):
                for dirpath, _dirnames, filenames in os.walk(root_dir, topdown=False, followlinks=False):
                    for filename in filenames:
                        os.utime(os.path.join(dirpath, filename), (mtime, mtime))
                    os.utime(dirpath, (mtime, mtime))

            # Pruning defaults off during rollout so lock-taking wrappers can deploy
            # ahead of enabling eviction on shared machines.
            self.assertIsNone(CACHE['prune_settings_from_env']({}))
            self.assertIsNone(CACHE['prune_settings_from_env']({'TLDA_LEAN_CACHE_PRUNE': '0'}))

            # Legacy unlocked cache dir with old top-level & .last-used timestamps,
            # but a nested file modified 10 minutes ago by an old lockless job.
            legacy_active = location / ('1' * 64)
            _art, nested_mapping = make_output(legacy_active, '0123456789abcdef', b'X' * 4000)
            (legacy_active / '.last-used').write_bytes(b'')
            old_ts = now - 10 * 86400.0
            set_tree_mtime(legacy_active, old_ts)
            recent_ts = now - 600.0
            os.utime(nested_mapping, (recent_ts, recent_ts))

            # Genuinely stale unlocked cache dir (10 days old everywhere).
            stale = location / ('2' * 64)
            make_output(stale, '0123456789abcdef', b'Y' * 4000)
            set_tree_mtime(stale, old_ts)

            settings = CACHE['prune_settings_from_env']({
                'TLDA_LEAN_CACHE_PRUNE': '1',
                'TLDA_LEAN_CACHE_MAX_AGE_DAYS': '7',
                'TLDA_LEAN_CACHE_MAX_DIRS': '0',
                'TLDA_LEAN_CACHE_MAX_BYTES': '0',
            })
            self.assertIsNotNone(settings)
            self.assertEqual(settings['min_age_seconds'], CACHE['DEFAULT_CACHE_MIN_AGE_SECONDS'])
            result = CACHE['prune_cache_directories'](location, now=now, stream=None, **settings)
            self.assertEqual(result['evicted'], [stale.name])
            self.assertEqual(result['skipped_recent'], [legacy_active.name])
            self.assertTrue(legacy_active.is_dir())
            self.assertFalse(stale.exists())

            # Under-lock TOCTOU guard: an unlocked legacy write happening between
            # scan and exclusive lock acquisition spares the directory.
            raced = location / ('3' * 64)
            _raced_art, raced_map = make_output(raced, '0123456789abcdef', b'Z' * 4000)
            set_tree_mtime(raced, old_ts)
            original_acquire = CACHE['try_acquire_prune_locks']

            def touch_during_eviction(target_entry, *, create_external_lock):
                if create_external_lock and target_entry == raced:
                    os.utime(raced_map, (now - 10.0, now - 10.0))
                return original_acquire(target_entry, create_external_lock=create_external_lock)

            with patch.dict(CACHE['prune_cache_directories'].__globals__,
                            {'try_acquire_prune_locks': touch_during_eviction}):
                raced_result = CACHE['prune_cache_directories'](
                    location, active_cache=legacy_active, max_age_days=7.0, max_dirs=0, max_bytes=0,
                    min_age_seconds=0.0, now=now, stream=None,
                )
            self.assertEqual(raced_result['evicted'], [])
            self.assertEqual(raced_result['skipped_recent'], [raced.name])
            self.assertTrue(raced.is_dir())

    def test_prune_enforces_max_bytes_and_env_disable(self):
        with tempfile.TemporaryDirectory() as directory:
            location = Path(directory).resolve() / 'tlda-lean'
            location.mkdir(parents=True)
            now = 1_800_000_000.0
            for idx, char in enumerate(('1', '2', '3')):
                entry = location / (char * 64)
                make_output(entry, '0123456789abcdef', b'X' * 4000)
                stamp = entry / '.last-used'
                stamp.write_bytes(b'')
                ts = now - (3 - idx) * 86400.0
                for dirpath, _dirnames, filenames in os.walk(entry, topdown=False, followlinks=False):
                    for filename in filenames:
                        os.utime(os.path.join(dirpath, filename), (ts, ts))
                    os.utime(dirpath, (ts, ts))

            self.assertIsNone(CACHE['prune_settings_from_env']({'TLDA_LEAN_CACHE_PRUNE': '0'}))
            settings = CACHE['prune_settings_from_env']({
                'TLDA_LEAN_CACHE_PRUNE': '1',
                'TLDA_LEAN_CACHE_MAX_AGE_DAYS': '14',
                'TLDA_LEAN_CACHE_MAX_DIRS': '10',
                'TLDA_LEAN_CACHE_MAX_BYTES': '5000',
            })
            import io
            log = io.StringIO()
            result = CACHE['prune_cache_directories'](location, now=now, stream=log, **settings)
            self.assertEqual(result['evicted'], ['1' * 64, '2' * 64])
            self.assertTrue((location / ('3' * 64)).is_dir())
            self.assertIn('reclaiming', log.getvalue())


if __name__ == '__main__':
    unittest.main()
