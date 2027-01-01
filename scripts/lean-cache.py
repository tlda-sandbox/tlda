#!/usr/bin/env python3
"""Run ordinary Lake builds with an optional private R2 artifact cache."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, nullcontext
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

SCOPE = r'[A-Za-z0-9_][A-Za-z0-9_.-]*'
HASH = r'[0-9a-f]{16}'
CACHE_DIR_NAME = re.compile(r'[0-9a-f]{64}')
CACHE_LOCKS_DIR = '.locks'
CACHE_LOCK_NAME = '.lock'
CACHE_STAMP_NAME = '.last-used'
DEFAULT_CACHE_MAX_AGE_DAYS = 7.0
DEFAULT_CACHE_MAX_DIRS = 12
DEFAULT_CACHE_MAX_BYTES = 24 * 1024 ** 3
DEFAULT_CACHE_MIN_AGE_SECONDS = 6 * 3600.0
ARTIFACT = rf'artifacts/{HASH}(?:\.[A-Za-z0-9_.+-]+)?'
MAPPING = rf'outputs/({SCOPE})/{HASH}\.json'
DOWNLOADS = 24
SOURCES_PREFIX = 'lake-sources-v1'
CACHE_SECRETS = {'R2_LEAN_KEY_ID', 'R2_LEAN_ACCESS_KEY', 'TS_AUTHKEY'}
UPSTREAM_MATHLIB_URL = re.compile(
    r'(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)'
    r'leanprover-community/mathlib4(?:\.git)?/?', re.IGNORECASE,
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checked_path(root, relative):
    path = root / relative
    require(path.is_relative_to(root) and path.resolve() == path, f'Unsafe cache path {path}')
    return path


def read_json(root, relative):
    path = checked_path(root, relative)
    require(path.is_file(), f'Missing Lean cache file {path}')
    return json.loads(path.read_bytes())


def measure(path):
    require(path.is_file(), f'Missing Lean cache file {path}')
    with path.open('rb') as stream:
        size = os.fstat(stream.fileno()).st_size
        return {'sha256': hashlib.file_digest(stream, 'sha256').hexdigest(), 'size': size}


def concurrently(work, items):
    workers = ThreadPoolExecutor(DOWNLOADS)
    try:
        return list(workers.map(work, items))
    finally:
        workers.shutdown(cancel_futures=True)


def integrity(entry):
    return {'sha256': entry['sha256'], 'size': entry['size']}


def references(path):
    mapping = read_json(path.parent, path.name)
    require(isinstance(mapping, dict) and set(mapping) == {'schemaVersion', 'service', 'data'}
            and mapping['schemaVersion'] == '2026-02-25' and mapping['service'] is None,
            f'{path}: expected a native local Lake cache mapping')

    data = mapping['data']
    if isinstance(data, str):
        descriptors = [data]
    else:
        optional = ('rs', 'r', 'c', 'b', 'l')
        require(isinstance(data, dict) and set(data) <= {'m', 'o', 'i', *optional}
                and type(data.get('m', False)) is bool and isinstance(data.get('o'), list)
                and 1 <= len(data['o']) <= 3 and 'i' in data, f'{path}: invalid Lake module descriptor')
        descriptors = [*data['o'], data['i'], *(data[key] for key in optional if key in data)]
    require(all(isinstance(d, str) and re.fullmatch(ARTIFACT, f'artifacts/{d}') for d in descriptors),
            f'{path}: invalid Lake artifact descriptor')
    return sorted({f'artifacts/{descriptor}' for descriptor in descriptors})


def validate(files, scopes, base):
    require(isinstance(files, dict), 'Expected Lean cache files')
    refs = set()
    artifacts = set()
    sizes = {}
    for path, entry in files.items():
        is_artifact = re.fullmatch(ARTIFACT, path)
        mapping = re.fullmatch(MAPPING, path)
        require(is_artifact or (mapping and mapping[1] in scopes), f'Unapproved Lean cache path {path}')
        fields = {'sha256', 'size'} if is_artifact else {'sha256', 'size', 'artifacts'}
        require(isinstance(entry, dict) and set(entry) == fields
                and isinstance(entry['sha256'], str) and re.fullmatch('[0-9a-f]{64}', entry['sha256'])
                and type(entry['size']) is int and entry['size'] >= 0, f'Invalid Lean cache receipt for {path}')
        require(sizes.setdefault(entry['sha256'], entry['size']) == entry['size'], f'Conflicting Lean cache sizes for {path}')
        require(path not in base or base[path] == entry, f'Conflicting verified Lean cache file {path}')
        if is_artifact:
            artifacts.add(path)
        else:
            children = entry['artifacts']
            require(isinstance(children, list) and all(isinstance(child, str) for child in children)
                    and children == sorted(set(children)), f'Invalid artifact list for {path}')
            refs.update(children)
    require(artifacts <= refs and all(re.fullmatch(ARTIFACT, ref) and (ref in artifacts or ref in base) for ref in refs),
            'Lean cache receipt has missing artifacts or unreferenced objects')


def cached_objects(cache, files):
    matches = set()
    objects = {}
    for path, entry in files.items():
        target = checked_path(cache, path)
        if target.exists() and measure(target) == integrity(entry):
            matches.add(path)
            objects[entry['sha256']] = target
    return matches, objects


def install(source, target, mode=0o600):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as stream:
        temporary = Path(stream.name)
    try:
        shutil.copyfile(source, temporary)
        temporary.chmod(mode)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def key_hash(value):
    return hashlib.sha256(canonical(value)).hexdigest()


class R2:
    def __init__(self, client, bucket, prefix, client_error):
        self.client, self.bucket, self.prefix = client, bucket, prefix
        self.client_error = client_error
        # Older botocore releases do not model IfNoneMatch for PutObject.
        # Add the documented header before the SDK signs the request.
        # Each R2 on a shared client adds this handler, and assigning a header
        # that is present would send it twice, which breaks the signature.
        def create_only(request, **_):
            del request.headers['If-None-Match']
            request.headers['If-None-Match'] = '*'

        client.meta.events.register('before-sign.s3.PutObject', create_only)

    def keys(self, prefix):
        start = self.prefix + '/' + prefix
        for page in self.client.get_paginator('list_objects_v2').paginate(Bucket=self.bucket, Prefix=start):
            for item in page.get('Contents', []):
                yield item['Key'][len(self.prefix) + 1:], item['ETag']

    def get(self, key):
        try:
            return self.client.get_object(Bucket=self.bucket, Key=self.prefix + '/' + key)['Body']
        except self.client_error as error:
            if error.response['Error']['Code'] in ('NoSuchKey', '404', 'NotFound'):
                raise ValueError(f'Expected Lean cache object {key} is missing from R2') from error
            raise

    def put_new(self, key, data):
        try:
            result = self.client.put_object(Bucket=self.bucket, Key=self.prefix + '/' + key, Body=data)
            return result['ETag']
        except self.client_error as error:
            if error.response['Error']['Code'] not in ('PreconditionFailed', '412'):
                raise
            return False

    def has(self, key):
        try:
            self.client.head_object(Bucket=self.bucket, Key=self.prefix + '/' + key)
            return True
        except self.client_error as error:
            if error.response['Error']['Code'] not in ('NoSuchKey', '404', 'NotFound'):
                raise
            return False


def object_key(entry):
    return f"objects/{entry['sha256']}"


def read_object(storage, entry, path):
    with closing(storage.get(object_key(entry))) as stream, path.open('wb') as out:
        shutil.copyfileobj(stream, out)
    require(measure(path) == integrity(entry), f'Lean cache object {object_key(entry)} failed length or SHA-256 verification')


def path_inputs(directory):
    files = []
    for current, children, names in os.walk(directory):
        children[:] = sorted(name for name in children if name not in {'.git', '.lake', '.tlda-probe'})
        for name in sorted(names):
            if name.endswith('.lean') or name in {'lakefile.toml', 'lake-manifest.json', 'lean-toolchain'}:
                file = Path(current) / name
                relative = file.relative_to(directory).as_posix()
                files.append([relative, measure(checked_path(directory, relative))['sha256']])
    require(files, f'No Lake build inputs in path dependency {directory}')
    return key_hash(files)


def package_name(entry):
    # Lake uses Name.toString (escape := false) for both PackageEntry.dirName
    # and Package.cacheScope. The manifest can spell doc-gen4 as «doc-gen4».
    name = entry['name']
    if isinstance(name, str) and name.startswith('«') and name.endswith('»'):
        name = name[1:-1]
    require(isinstance(name, str) and re.fullmatch(SCOPE, name), f'Invalid Lake package {entry["name"]!r}')
    return name


def path_dependency_inputs(root, manifest):
    return {package_name(dependency): path_inputs((root / dependency['dir']).resolve(strict=True))
            for dependency in manifest['packages'] if dependency['type'] == 'path'}


def scopes_for(manifest, project, runtime):
    name = package_name(manifest)
    identities = {name: ['project', project, name]}
    for dependency in manifest['packages']:
        package = package_name(dependency)
        require(package not in identities, f'Duplicate Lake package {package}')
        if dependency['type'] == 'git':
            pin = dependency['rev']
            require(re.fullmatch('[0-9a-f]{40}', pin), f'Unpinned Lake dependency {package}')
            identities[package] = ['git', package, pin]
        elif dependency['type'] == 'path':
            identities[package] = ['project', package, package]
        else:
            raise ValueError(f'Unsupported Lake dependency {package}')
    return {name: f'outputs/{runtime}/{key_hash(identity)}/' for name, identity in identities.items()}


def cache_directory(location, endpoint, bucket, prefix, prefixes):
    return checked_path(location.resolve(), key_hash([endpoint, bucket, prefix, prefixes]))


def packages_directory(root, manifest):
    packages = Path(manifest.get('packagesDir') or '.lake/packages')
    if not packages.is_absolute() and '..' not in packages.parts:
        return root / packages
    # A nested docs package may use its declared parent project's packages.
    # Verify that the parent owns this directory before reading any checkout.
    parent = next((dep for dep in manifest['packages'] if dep['type'] == 'path'
                   and not dep.get('copy') and Path(dep['dir']) == Path('..')), None)
    require(packages == Path('../.lake/packages') and parent, f'Invalid Lake packagesDir {packages}')
    owner = read_json(root.parent, 'lake-manifest.json')
    require(package_name(owner) == package_name(parent)
            and Path(owner.get('packagesDir') or '.lake/packages') == Path('.lake/packages'),
            f'Lake packagesDir {packages} does not belong to the declared parent {parent["name"]}')
    return checked_path(root.parent, '.lake/packages')


def check_git_dependencies(root, manifest, env, *, allow_missing=False):
    packages = packages_directory(root, manifest)
    for dependency in manifest['packages']:
        if dependency['type'] != 'git':
            continue
        name, expected = package_name(dependency), dependency['rev']
        directory = packages / name
        if not packages.is_relative_to(root):
            require(not directory.is_symlink(), f'Unsafe shared Lake dependency path {directory}')
        if allow_missing and not directory.exists():
            continue
        directory = directory.resolve(strict=True)
        command = ['git', '-C', str(directory)]
        checkout, actual = subprocess.check_output([*command, 'rev-parse', '--show-toplevel', 'HEAD'], env=env, text=True).splitlines()
        require(Path(checkout).resolve() == directory and actual == expected,
                f'Lake dependency {name} is at {actual} in {checkout}, expected {expected} in {directory}')
        dirty = subprocess.check_output([*command, 'status', '--porcelain'], env=env, text=True).strip()
        require(not dirty, f'Lake dependency {name} at {expected} has changed files:\n{dirty[:2000]}')


def merge(files, path, entry):
    require(path not in files or files[path] == entry, f'Conflicting immutable Lean cache file {path}')
    files[path] = entry


def local_description(cache, key):
    return checked_path(cache, f'.r2-mappings/{key_hash(key)}.json')


def write_description(cache, key, etag, value):
    path = local_description(cache, key)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(canonical({'etag': etag, 'value': value}))
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def inventory(storage, prefixes, cache):
    def describe(listed):
        key, etag = listed
        path = local_description(cache, key)
        saved = read_json(path.parent, path.name) if path.exists() else {}
        if saved.get('etag') == etag:
            return saved['value']
        with closing(storage.get(key)) as stream:
            entry = json.load(stream)
        write_description(cache, key, etag, entry)
        return entry

    files = {}
    for package, prefix in prefixes.items():
        listing = list(storage.keys(prefix))
        for key, _ in listing:
            require(re.fullmatch(rf'{HASH}\.json', key.removeprefix(prefix)), f'Invalid Lean cache mapping key {key}')
        for (key, _), entry in zip(listing, concurrently(describe, listing)):
            path = f'outputs/{package}/{key.removeprefix(prefix)}'
            merge(files, path, entry['mapping'])
            require(set(entry['artifacts']) == set(entry['mapping']['artifacts']),
                    f'Lean cache mapping {key} has an incomplete artifact list')
            for artifact, stamp in entry['artifacts'].items():
                merge(files, artifact, stamp)
    validate(files, prefixes, {})
    return files


def dependency_objects(files, scopes):
    # Only the current, validated R2 inventory can authorize a local hit.
    objects = {}
    for path, entry in files.items():
        if 'artifacts' not in entry:
            continue
        scope = scopes.get(path.split('/')[1])
        if scope:
            for member in [path, *entry['artifacts']]:
                digest = files[member]['sha256']
                objects.setdefault(digest, set()).add(f'{scope}-{digest}')
    return objects


@contextmanager
def dependency_pool(location):
    # Anchor operations to the directory itself, even if its name is replaced.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(location, flags)
    try:
        try:
            os.mkdir('.r2-dependency-objects', 0o700, dir_fd=parent)
        except FileExistsError:
            pass
        pool = os.open('.r2-dependency-objects', flags, dir_fd=parent)
        try:
            info = os.fstat(pool)
            require(info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                    'Lean dependency object store must be private to the current user')
            yield pool
        finally:
            os.close(pool)
    finally:
        os.close(parent)


def pool_has(pool, name):
    try:
        info = os.stat(name, dir_fd=pool, follow_symlinks=False)
    except FileNotFoundError:
        return False
    require(stat.S_ISREG(info.st_mode), f'Unsafe dependency cache object {name}')
    return True


def snapshot_object(source, target, entry, *, dir_fd=None):
    try:
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except FileNotFoundError:
        return False
    with os.fdopen(fd, 'rb') as stream:
        require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode), f'Unsafe dependency cache object {source}')
        with target.open('wb') as output:
            shutil.copyfileobj(stream, output)
    return measure(target) == integrity(entry)


def save_dependency_object(pool, name, source):
    temporary = '.incoming-' + os.urandom(12).hex()
    with source.open('rb') as stream:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=pool)
        try:
            with os.fdopen(fd, 'wb') as output:
                shutil.copyfileobj(stream, output)
                os.fchmod(output.fileno(), 0o400)
            os.replace(temporary, name, src_dir_fd=pool, dst_dir_fd=pool)
        finally:
            try:
                os.unlink(temporary, dir_fd=pool)
            except FileNotFoundError:
                pass


def restore(storage, cache, files, temporary, dependency_scopes=None):
    started = time.monotonic()
    matches, objects = cached_objects(cache, files)
    local_seconds = time.monotonic() - started
    shared = dependency_objects(files, dependency_scopes or {})
    entries = {entry['sha256']: entry for entry in files.values()}
    with (dependency_pool(cache.parent) if shared else nullcontext()) as pool:
        def fetch(digest):
            entry = entries[digest]
            names = sorted(shared.get(digest, ()))
            missing = [name for name in names if not pool_has(pool, name)]
            local = objects.get(digest)
            if local is not None and not missing:
                return False
            source = temporary / digest
            relative = local.relative_to(cache).as_posix() if local is not None else None
            hit = relative is not None and snapshot_object(checked_path(cache, relative), source, entry)
            if not hit:
                if relative is not None:
                    matches.discard(relative)
                for name in names:
                    if name not in missing:
                        if snapshot_object(name, source, entry, dir_fd=pool):
                            hit = True
                            break
                        missing.append(name)
            if not hit:
                read_object(storage, entry, source)
            for name in missing:
                save_dependency_object(pool, name, source)
            objects[digest] = source
            return not hit

        downloads = sum(concurrently(fetch, entries))
    for path, entry in files.items():
        if 'artifacts' in entry:
            require(references(objects[entry['sha256']]) == entry['artifacts'],
                    f'{path}: artifact list differs from the native Lake mapping')
    missing = files.keys() - matches
    for path in sorted(missing):
        target = checked_path(cache, path)
        install(objects[files[path]['sha256']], target, mode=0o400 if path.startswith('artifacts/') else 0o600)
    return len(missing), downloads, local_seconds


def publish(storage, cache, prefixes, files, temporary, *, pool=None, dependency_scopes=None):
    dependency_scopes = dependency_scopes or {}
    known = {entry['sha256'] for entry in files.values()}
    count = 0
    for scope, prefix in prefixes.items():
        dependency_scope = dependency_scopes.get(scope)
        directory = checked_path(cache, f'outputs/{scope}')
        for candidate in sorted(directory.glob('*.json')):
            path = candidate.relative_to(cache).as_posix()
            if not re.fullmatch(MAPPING, path):
                continue
            candidate = checked_path(cache, path)
            if path in files:
                previous = files[path]
                if measure(candidate) != integrity(previous):
                    # Lake expands an archive-only module mapping under its
                    # existing input hash after restoring it.
                    artifacts = previous['artifacts']
                    require(len(artifacts) == 1 and artifacts[0].endswith('.ltar') and artifacts[0] in references(candidate),
                            f'Local Lake mapping differs from immutable R2 cache file {path}')
                continue
            native = read_json(directory, candidate.name)
            if isinstance(native, dict) and native.get('service') is not None:
                continue
            mapping = dict(measure(candidate), artifacts=references(candidate))
            artifacts = {artifact: measure(checked_path(cache, artifact)) for artifact in mapping['artifacts']}
            delta = {path: mapping, **artifacts}
            validate(delta, prefixes, files)
            for relative, entry in delta.items():
                digest = entry['sha256']
                name = f'{dependency_scope}-{digest}' if dependency_scope else None
                share = name is not None and not pool_has(pool, name)
                source = temporary / digest
                if digest not in known:
                    key = object_key(entry)
                    if not storage.has(key):
                        with checked_path(cache, relative).open('rb') as stream:
                            storage.put_new(key, stream)
                    read_object(storage, entry, source)
                    known.add(digest)
                elif share:
                    if not snapshot_object(checked_path(cache, relative), source, entry):
                        read_object(storage, entry, source)
                else:
                    continue
                if share:
                    save_dependency_object(pool, name, source)
                source.unlink()
            value = {'mapping': mapping, 'artifacts': artifacts}
            key = prefix + candidate.name
            etag = storage.put_new(key, canonical(value))
            if etag:
                write_description(cache, key, etag, value)
            else:
                with closing(storage.get(key)) as stream:
                    require(json.load(stream) == value, f'Conflicting immutable Lean cache mapping {key}')
            count += 1
    print(f'Lake cache published {count} mapping descriptions', file=sys.stderr)


def real_lake():
    configured = os.environ.get('TLDA_REAL_LAKE')
    wrapper = Path(__file__).resolve()
    if configured:
        lake = Path(configured)
        require(lake.is_absolute() and lake.resolve() != wrapper and os.access(lake, os.X_OK),
                'TLDA_REAL_LAKE must name the absolute real Lake launcher')
        return str(lake)
    for directory in os.get_exec_path():
        lake = Path(directory).resolve() / 'lake'
        if lake.resolve() != wrapper and lake.is_file() and os.access(lake, os.X_OK):
            return str(lake)
    raise ValueError('No real Lake launcher found on PATH')


def hydrate_mathlib(lake, root, manifest, args, env):
    if '--no-build' in args or not any(package_name(item) == 'mathlib' for item in manifest['packages']):
        return
    packages = packages_directory(root, manifest)
    if (packages / 'mathlib/.lake/build/lib/lean/Mathlib.olean').is_file():
        return
    probe = [lake, 'build', '--no-build', 'mathlib/+Mathlib:olean']
    result = subprocess.run(probe, env=env)
    if result.returncode == 3:
        subprocess.run([lake, 'exe', 'cache', 'get'], env=env, check=True)
    elif result.returncode:
        raise subprocess.CalledProcessError(result.returncode, probe)


def connect():
    """Return a function giving the R2 storage under a key prefix, plus its location."""
    bucket = os.environ.get('TLDA_LEAN_CACHE_BUCKET')
    endpoint = os.environ.get('AWS_ENDPOINT_URL_S3') or os.environ.get('AWS_ENDPOINT_URL')
    access_key = os.environ.get('R2_LEAN_KEY_ID')
    secret_key = os.environ.get('R2_LEAN_ACCESS_KEY')
    missing = [name for name, value in (
        ('TLDA_LEAN_CACHE_BUCKET', bucket),
        ('AWS_ENDPOINT_URL_S3', endpoint),
        ('R2_LEAN_KEY_ID', access_key),
        ('R2_LEAN_ACCESS_KEY', secret_key),
    ) if not value]
    require(not missing, 'missing workspace environment variables: ' + ', '.join(missing))
    require(endpoint.startswith('https://'), 'Lean cache needs an HTTPS R2 endpoint in AWS_ENDPOINT_URL_S3')

    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError

    client = boto3.client('s3', endpoint_url=endpoint, region_name='auto', aws_access_key_id=access_key,
                          aws_secret_access_key=secret_key,
                          config=Config(s3={'addressing_style': 'path'}, max_pool_connections=DOWNLOADS))
    return lambda prefix: R2(client, bucket, prefix, ClientError), endpoint, bucket


@contextmanager
def storage_errors():
    from botocore.exceptions import BotoCoreError, ClientError
    try:
        yield
    except ClientError as error:
        status = error.response.get('ResponseMetadata', {}).get('HTTPStatusCode')
        code = error.response.get('Error', {}).get('Code')
        raise ValueError(f'R2 {error.operation_name} failed with HTTP status {status} ({code})') from None
    except BotoCoreError as error:
        raise ValueError(f'R2 cache request failed with {type(error).__name__}') from None


def source_key(name, revision):
    return f'{name}/{revision}.pack'


def head_revision(directory, env):
    result = subprocess.run(['git', '-C', str(directory), 'rev-parse', '--verify', 'HEAD'],
                            env=env, capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else None


def unpack_source(pack, directory, url, revision, env):
    """Check out one commit from its pack. Git names objects by their content,
    so a checkout of the pinned commit is that commit's exact source."""
    def git(*args, **options):
        subprocess.run(['git', '-C', str(directory), *args], env=env, check=True, stdout=subprocess.DEVNULL, **options)

    directory.mkdir()
    git('init', '--quiet')
    with pack.open('rb') as stream:
        git('index-pack', '--stdin', stdin=stream)
    (directory / '.git/shallow').write_text(revision + '\n')
    git('remote', 'add', 'origin', url)
    git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', revision)


def place_sources(root, manifest, env, storage_at):
    """Put each pinned Git dependency in place from R2, so Lake has nothing to fetch."""
    packages = packages_directory(root, manifest)
    absent = []
    for dependency in manifest['packages']:
        if dependency['type'] != 'git':
            continue
        name, revision = package_name(dependency), dependency['rev']
        require(re.fullmatch('[0-9a-f]{40}', revision), f'Unpinned Lake dependency {name}')
        directory = packages / name
        if directory.exists():
            actual = head_revision(directory, env)
            require(actual == revision, f'Lake dependency {name} is at {actual} in {directory}, expected {revision}. '
                    'Move that folder aside to restore the pinned source from R2')
        else:
            absent.append((name, revision, dependency['url'], directory))
    if not absent:
        return
    with storage_errors():
        storage = storage_at(SOURCES_PREFIX)
        unavailable = [f'{name} at {revision}' for name, revision, _, _ in absent
                       if not storage.has(source_key(name, revision))]
        require(not unavailable, 'these packages have no source in the shared cache, and this workspace does not fetch '
                'from GitHub: ' + ', '.join(unavailable) + '. scripts/lean-sources.py uploads them from another machine')
        packages.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=packages, prefix='.incoming-') as temporary:
            def place(item):
                name, revision, url, directory = item
                pack, checkout = Path(temporary) / f'{name}.pack', Path(temporary) / name
                with closing(storage.get(source_key(name, revision))) as stream, pack.open('wb') as out:
                    shutil.copyfileobj(stream, out)
                unpack_source(pack, checkout, url, revision, env)
                checkout.rename(directory)

            concurrently(place, absent)
    print(f'Lake sources restored {len(absent)} packages from R2', file=sys.stderr)


def lake_environment():
    env = {key: value for key, value in os.environ.items() if key not in CACHE_SECRETS}
    if sources_from_cache():
        # Without this, any Lake command that finds a source missing would clone it.
        env['GIT_ALLOW_PROTOCOL'] = 'file'
    return env


def managed():
    return os.environ.get('TLDA_LEAN_CACHE_REQUIRED') == '1'


def sources_from_cache():
    # A managed machine that may read GitHub sets TLDA_LEAN_SOURCES=github.
    return managed() and os.environ.get('TLDA_LEAN_SOURCES') != 'github'


def format_bytes(count):
    for unit, scale in (('GiB', 1024 ** 3), ('MiB', 1024 ** 2), ('KiB', 1024)):
        if count >= scale:
            return f'{count / scale:.2f} {unit}'
    return f'{count} B'


def external_lock_path(location, cache_name, *, create_dir=True):
    location = Path(location)
    require(CACHE_DIR_NAME.fullmatch(cache_name), f'Unsafe Lean cache key {cache_name}')
    locks_dir = location / CACHE_LOCKS_DIR
    require(not locks_dir.is_symlink(), f'Unsafe Lean cache lock directory {locks_dir}')
    if create_dir:
        location.mkdir(parents=True, mode=0o700, exist_ok=True)
        locks_dir.mkdir(mode=0o700, exist_ok=True)
        require(not locks_dir.is_symlink() and locks_dir.is_dir(), f'Unsafe Lean cache lock directory {locks_dir}')
    elif locks_dir.exists():
        require(locks_dir.is_dir(), f'Unsafe Lean cache lock directory {locks_dir}')
    lock_path = locks_dir / f'{cache_name}.lock'
    require(not lock_path.is_symlink(), f'Unsafe Lean cache lock {lock_path}')
    return lock_path


def touch_cache_stamp(cache):
    stamp = cache / CACHE_STAMP_NAME
    require(not stamp.is_symlink(), f'Unsafe Lean cache stamp {stamp}')
    fd = os.open(stamp, os.O_CREAT | os.O_WRONLY | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        os.utime(fd, None)
    finally:
        os.close(fd)


@contextmanager
def active_cache_lock(cache):
    cache = Path(cache)
    # Lock a stable per-key file outside the removable directory before mkdir
    # so pruning cannot unlink the locked inode out from under a starting build.
    lock_path = external_lock_path(cache.parent, cache.name, create_dir=True)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH)
        require(not cache.is_symlink(), f'Unsafe Lean cache directory {cache}')
        cache.mkdir(parents=True, mode=0o700, exist_ok=True)
        touch_cache_stamp(cache)
        yield
        if cache.is_dir() and not cache.is_symlink():
            touch_cache_stamp(cache)
    finally:
        os.close(fd)


def inspect_cache_entry(entry):
    total = 0
    newest = entry.lstat().st_mtime
    for dirpath, dirnames, filenames in os.walk(entry, followlinks=False):
        try:
            dir_st = os.lstat(dirpath)
        except FileNotFoundError:
            continue
        if not stat.S_ISLNK(dir_st.st_mode) and dir_st.st_mtime > newest:
            newest = dir_st.st_mtime
        for dirname in dirnames:
            try:
                st = os.lstat(os.path.join(dirpath, dirname))
            except FileNotFoundError:
                continue
            if not stat.S_ISLNK(st.st_mode) and st.st_mtime > newest:
                newest = st.st_mtime
        for filename in filenames:
            try:
                st = os.lstat(os.path.join(dirpath, filename))
            except FileNotFoundError:
                continue
            if stat.S_ISLNK(st.st_mode):
                continue
            if st.st_mtime > newest:
                newest = st.st_mtime
            if stat.S_ISREG(st.st_mode):
                total += st.st_size
    return {'bytes': total, 'last_used': newest}


def cache_last_used(entry):
    return inspect_cache_entry(entry)['last_used']


def directory_bytes(entry):
    return inspect_cache_entry(entry)['bytes']


def rmtree_readonly(path):
    def make_writable_and_retry(func, failed_path):
        if not os.path.islink(failed_path):
            os.chmod(failed_path, 0o700 if os.path.isdir(failed_path) else 0o600)
        func(failed_path)

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=lambda func, p, _exc: make_writable_and_retry(func, p))
    else:
        shutil.rmtree(path, onerror=lambda func, p, _exc: make_writable_and_retry(func, p))


def try_acquire_prune_locks(entry, *, create_external_lock):
    fds = []
    flags_nofollow = getattr(os, 'O_NOFOLLOW', 0)
    try:
        ext_lock = external_lock_path(entry.parent, entry.name, create_dir=create_external_lock)
        if create_external_lock or ext_lock.exists():
            if ext_lock.is_symlink() or ext_lock.is_dir():
                return None
            open_flags = (
                os.O_CREAT | os.O_RDWR | flags_nofollow
                if create_external_lock
                else os.O_RDWR | flags_nofollow
            )
            fd = os.open(ext_lock, open_flags, 0o600)
            fds.append(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if not os.path.samestat(os.fstat(fd), ext_lock.lstat()):
                for opened in fds:
                    os.close(opened)
                return None
        if not entry.exists() or entry.is_symlink() or not entry.is_dir():
            for opened in fds:
                os.close(opened)
            return None
        # Also respect any existing inner Lake or legacy *.lock files without
        # creating locks inside the removable directory.
        for child in entry.iterdir():
            if child.name != CACHE_LOCK_NAME and not child.name.endswith('.lock'):
                continue
            if child.is_symlink() or child.is_dir():
                for opened in fds:
                    os.close(opened)
                return None
            if not child.is_file():
                continue
            fd = os.open(child, os.O_RDWR | flags_nofollow)
            fds.append(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if not os.path.samestat(os.fstat(fd), child.lstat()):
                for opened in fds:
                    os.close(opened)
                return None
        return fds
    except (FileNotFoundError, ValueError):
        for opened in fds:
            os.close(opened)
        return None
    except OSError as error:
        for opened in fds:
            os.close(opened)
        if error.errno in {errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES, errno.ELOOP}:
            return None
        raise


def prune_settings_from_env(environ=None):
    env = os.environ if environ is None else environ
    # Opt-in by default so rolling out lock-taking wrappers cannot evict caches
    # under in-flight older lockless jobs; enable with TLDA_LEAN_CACHE_PRUNE=1
    # once running jobs on the machine hold external cache locks.
    enabled = (env.get('TLDA_LEAN_CACHE_PRUNE') or '0').strip().lower()
    if enabled not in {'1', 'true', 'yes', 'on'}:
        return None

    def parse_limit(name, default, parser):
        raw = env.get(name)
        if raw is None or not raw.strip():
            return default
        token = raw.strip().lower()
        if token == 'none':
            return None
        value = parser(token)
        require(value >= 0, f'{name} must be non-negative')
        return value

    return {
        'max_age_days': parse_limit('TLDA_LEAN_CACHE_MAX_AGE_DAYS', DEFAULT_CACHE_MAX_AGE_DAYS, float),
        'max_dirs': parse_limit('TLDA_LEAN_CACHE_MAX_DIRS', DEFAULT_CACHE_MAX_DIRS, int),
        'max_bytes': parse_limit('TLDA_LEAN_CACHE_MAX_BYTES', DEFAULT_CACHE_MAX_BYTES, int),
        'min_age_seconds': parse_limit('TLDA_LEAN_CACHE_MIN_AGE_SECONDS', DEFAULT_CACHE_MIN_AGE_SECONDS, float),
    }


def prune_cache_directories(
    location,
    *,
    active_cache=None,
    max_age_days=DEFAULT_CACHE_MAX_AGE_DAYS,
    max_dirs=DEFAULT_CACHE_MAX_DIRS,
    max_bytes=DEFAULT_CACHE_MAX_BYTES,
    min_age_seconds=DEFAULT_CACHE_MIN_AGE_SECONDS,
    now=None,
    stream=sys.stderr,
):
    location = Path(location)
    if not location.exists() or location.is_symlink() or not location.is_dir():
        return {'evicted': [], 'reclaimed_bytes': 0, 'skipped_locked': [], 'skipped_recent': []}
    current_time = time.time() if now is None else float(now)
    active_resolved = active_cache.resolve() if active_cache is not None and active_cache.exists() else None
    active_name = active_cache.name if active_cache is not None else None
    pinned_count = 0
    pinned_bytes = 0
    skipped_locked = []
    skipped_recent = []
    candidates = []

    for entry in sorted(location.iterdir(), key=lambda p: p.name):
        if entry.name in {'.r2-dependency-objects', CACHE_LOCKS_DIR} or not CACHE_DIR_NAME.fullmatch(entry.name):
            continue
        if entry.is_symlink() or not entry.is_dir():
            continue
        try:
            is_active = (
                (active_name is not None and entry.name == active_name)
                or (active_resolved is not None and entry.resolve() == active_resolved)
            )
            info = inspect_cache_entry(entry)
            if is_active:
                pinned_count += 1
                pinned_bytes += info['bytes']
                continue
            probe_fds = try_acquire_prune_locks(entry, create_external_lock=False)
            if probe_fds is None:
                skipped_locked.append(entry.name)
                pinned_count += 1
                pinned_bytes += info['bytes']
                continue
            for opened in probe_fds:
                os.close(opened)
            if min_age_seconds is not None and (current_time - info['last_used']) < min_age_seconds:
                skipped_recent.append(entry.name)
                pinned_count += 1
                pinned_bytes += info['bytes']
                continue
            candidates.append({
                'path': entry,
                'name': entry.name,
                'last_used': info['last_used'],
                'bytes': info['bytes'],
            })
        except FileNotFoundError:
            continue

    candidates.sort(key=lambda item: (item['last_used'], item['name']))
    to_evict = []
    kept = []
    ttl_seconds = None if max_age_days is None else max_age_days * 86400.0
    for item in candidates:
        if ttl_seconds is not None and (current_time - item['last_used']) > ttl_seconds:
            to_evict.append(item)
        else:
            kept.append(item)

    kept_bytes = sum(item['bytes'] for item in kept)
    while kept and (
        (max_dirs is not None and (pinned_count + len(kept)) > max_dirs)
        or (max_bytes is not None and (pinned_bytes + kept_bytes) > max_bytes)
    ):
        oldest = kept.pop(0)
        kept_bytes -= oldest['bytes']
        to_evict.append(oldest)

    evicted = []
    reclaimed_bytes = 0
    for item in to_evict:
        entry = item['path']
        fds = try_acquire_prune_locks(entry, create_external_lock=True)
        if fds is None:
            if entry.exists():
                skipped_locked.append(item['name'])
            continue
        try:
            if not entry.exists() or entry.is_symlink() or not entry.is_dir():
                continue
            # Re-verify mtime under the exclusive external lock so an unlocked
            # legacy job that wrote inside the directory after scanning is spared.
            rechecked = inspect_cache_entry(entry)
            if rechecked['last_used'] > item['last_used'] or (
                min_age_seconds is not None and (current_time - rechecked['last_used']) < min_age_seconds
            ):
                skipped_recent.append(item['name'])
                continue
            rmtree_readonly(entry)
            evicted.append(item['name'])
            reclaimed_bytes += rechecked['bytes']
        except FileNotFoundError:
            continue
        finally:
            for opened in fds:
                os.close(opened)

    if evicted and stream is not None:
        noun = 'directory' if len(evicted) == 1 else 'directories'
        print(
            f'Lake cache pruned {len(evicted)} stale cache {noun}, '
            f'reclaiming {format_bytes(reclaimed_bytes)} ({reclaimed_bytes} bytes)',
            file=stream,
        )
    return {
        'evicted': evicted,
        'reclaimed_bytes': reclaimed_bytes,
        'skipped_locked': skipped_locked,
        'skipped_recent': skipped_recent,
    }


def build(lake, args):
    storage_at, endpoint, bucket = connect()
    root = Path.cwd()
    manifest = read_json(root, 'lake-manifest.json')
    root_name = package_name(manifest)
    project = os.environ.get('TLDA_LEAN_CACHE_SCOPE') or root_name
    abi = os.environ.get('TLDA_LEAN_CACHE_ABI') or [sys.platform, platform.machine(), *platform.libc_ver()]
    prefix = os.environ.get('TLDA_LEAN_CACHE_PREFIX', 'lake-v1')
    require(project and abi and prefix.strip('/'), 'Lean cache needs its project scope, native ABI and key prefix')
    storage = storage_at(prefix.strip('/'))
    env = {key: value for key, value in lake_environment().items()
           if not key.startswith(('AWS_', 'TLDA_LEAN_CACHE_')) and key != 'RCLONE_CONFIG'}
    if sources_from_cache():
        place_sources(root, manifest, env, storage_at)
    lean = subprocess.check_output(['lean', '--version'], env=env, text=True).strip()
    version = subprocess.check_output([lake, '--version'], env=env, text=True).strip()
    runtime = key_hash([lean, version, abi])
    prefixes = scopes_for(manifest, project, runtime)
    check_git_dependencies(root, manifest, env, allow_missing=True)
    path_inputs_before = path_dependency_inputs(root, manifest)
    location = Path(os.environ.get('LAKE_CACHE_DIR') or Path(os.environ.get('XDG_CACHE_HOME') or Path.home() / '.cache') / 'tlda-lean')
    cache = cache_directory(location, endpoint, bucket, prefix, prefixes)
    dependency_scopes = {
        name: key_hash([endpoint, bucket, prefix.strip('/'), dependency_prefix, path_inputs_before.get(name)])
        for name, dependency_prefix in prefixes.items() if name != root_name
    }
    env.update(LAKE_CACHE_DIR=str(cache), LAKE_ARTIFACT_CACHE='true', LAKE_RESTORE_ARTIFACTS='true')
    with active_cache_lock(cache), storage_errors():
        prune_config = prune_settings_from_env()
        if prune_config is not None:
            prune_cache_directories(location, active_cache=cache, **prune_config)
        started = time.monotonic()
        files = inventory(storage, prefixes, cache)
        inventory_seconds = time.monotonic() - started
        with tempfile.TemporaryDirectory() as directory:
            restored, downloads, local_seconds = restore(
                storage, cache, files, Path(directory).resolve(), dependency_scopes)
        print(f'Lake cache restored {restored} of {len(files)} files from {downloads} R2 objects '
              f'(inventory {inventory_seconds:.3f}s, local check {local_seconds:.3f}s)', file=sys.stderr)
        hydrate_mathlib(lake, root, manifest, args, env)
        result = subprocess.run([lake, *args], env=env)
        if result.returncode:
            return result.returncode
        require(read_json(root, 'lake-manifest.json') == manifest, 'Lake manifest changed during the shared build')
        require(path_dependency_inputs(root, manifest) == path_inputs_before,
                'Lake path dependency inputs changed during the shared build')
        check_git_dependencies(root, manifest, env)
        if '--no-build' not in args:
            # Lake can register warm Mathlib outputs as local mappings.
            # Keep the upstream cache as their publishing source.
            upstream_mathlib = any(
                package_name(package) == 'mathlib' and package['type'] == 'git'
                and UPSTREAM_MATHLIB_URL.fullmatch(package.get('url') or '')
                for package in manifest['packages']
            )
            publication = {scope: key for scope, key in prefixes.items() if scope != 'mathlib' or not upstream_mathlib}
            published_dependencies = dependency_scopes.keys() & publication.keys()
            with (tempfile.TemporaryDirectory() as directory,
                  dependency_pool(cache.parent) if published_dependencies else nullcontext() as pool):
                publish(storage, cache, publication, files, Path(directory).resolve(),
                        pool=pool, dependency_scopes=dependency_scopes)
    return 0


def main(args):
    lake = real_lake()
    informational = not args or args[0] in {'--version', 'help'} or '--help' in args or '-h' in args
    if sources_from_cache() and not informational and args[0] != 'build' and Path('lake-manifest.json').is_file():
        root = Path.cwd()
        place_sources(root, read_json(root, 'lake-manifest.json'), lake_environment(), lambda prefix: connect()[0](prefix))
    cache_enabled = managed() or bool(os.environ.get('TLDA_LEAN_CACHE_BUCKET'))
    if not cache_enabled or informational or args[0] != 'build':
        os.execve(lake, [lake, *args], lake_environment())
    return build(lake, args)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, TypeError, KeyError, ImportError, subprocess.CalledProcessError) as error:
        sys.exit(f'Lean cache: {error}')
