"""Prepare the compiler inputs of one accepted revision, never the paper tree."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tomllib


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checked_bytes(source, root, oid):
    require(source.resolve(strict=True) == source and source.is_relative_to(root), f'{source.name} traverses a link')
    data = source.read_bytes()
    require(hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest() == oid, f'{source.relative_to(root)} differs from accepted blob {oid}')
    return data


def package_config(directory, *, require_toml=False):
    if require_toml:
        require(not (directory / 'lakefile.lean').exists(), f'Competing Lake configuration in {directory.name}')
    package = tomllib.loads((directory / 'lakefile.toml').read_text())
    manifest = json.loads((directory / 'lake-manifest.json').read_text())
    # The launcher passes srcDir names to ssh. They must stay in the package.
    for target in package.get('lean_lib', []) + package.get('lean_exe', []):
        src = target.get('srcDir', '.')
        require(re.fullmatch(r'[A-Za-z0-9_./-]+', src) and not src.startswith('/') and '..' not in Path(src).parts,
                f'Unsupported Lake source directory {src!r}')
    for item in manifest['packages']:
        require(re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]*', item['name']), 'Invalid Lake dependency name')
        if item['type'] == 'git':
            require(re.fullmatch('[0-9a-f]{40}', item['rev']), f"Unpinned dependency {item['name']}")
        if require_toml and item['type'] == 'path':
            require(item.get('configFile', 'lakefile.toml') == 'lakefile.toml',
                    f"{item['name']} requires a non-TOML path dependency configuration")
    if require_toml:
        require(len({item['name'] for item in manifest['packages']}) == len(manifest['packages']),
                'Duplicate Lake dependency name')
    paths = {r['name']: r['path'] for r in package.get('require', []) if 'path' in r}
    locked = {r['name']: r['dir'] for r in manifest['packages'] if r['type'] == 'path'}
    require(paths == locked, 'Lake path dependencies differ from lake-manifest.json')
    return package['name'], paths


def stage_libraries(lake, project, stage, library, verify=False, explicit_pins=None):
    _, paths = package_config(lake, require_toml=explicit_pins is not None)
    named_pins = explicit_pins or {}
    require(named_pins.keys() <= paths.keys(), 'An explicit library pin names no Lake path dependency')
    git_env = None if explicit_pins is None else {**os.environ, 'GIT_OPTIONAL_LOCKS': '0'}
    pins = {}
    for name, relative in paths.items():
        target = (lake / relative).resolve()
        require(target.parent == stage and target != project and re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]*', target.name),
                f'Unsupported layout for Lake dependency {name} at {relative}')
        if explicit_pins is not None:
            require(not target.exists(), f'Lake dependency {name} would overwrite {target}')
        pin = named_pins.get(name)
        checkout = pin['dir'] if pin else library
        configured = ('a machine-configured TLDA_LEAN_LIBRARY' if explicit_pins is None
                      else 'TLDA_LEAN_LIBRARY or an explicit --library pin')
        require(checkout, f'{name} at {relative} needs {configured}')
        lib = Path(checkout).resolve(strict=True)

        def git(*args):
            return subprocess.check_output(['git', '-C', str(lib), *args], env=git_env)

        head = git('rev-parse', 'HEAD').decode().strip()
        revision = head
        if explicit_pins is not None:
            require(Path(git('rev-parse', '--show-toplevel').decode().strip()).resolve() == lib,
                    f'{name} requires the root of a standalone Git checkout')
            require(not git('status', '--porcelain'), f'{name} at {head} has uncommitted files')
            if pin:
                revision = pin['commit']
                require(re.fullmatch('[0-9a-f]{40}', revision) and git('rev-parse', '--verify', f'{revision}^{{commit}}').decode().strip() == revision,
                        f'{name} requires an exact Git commit')
        pins[name] = revision
        if not verify:
            for member in git('ls-tree', '-r', '-z', revision).split(b'\0'):
                if not member:
                    continue
                meta, raw = member.split(b'\t', 1)
                filename = raw.decode()
                if filename.endswith('.lean') or filename in ('lean-toolchain', 'lakefile.toml', 'lake-manifest.json'):
                    require(meta.startswith(b'100'), f'{filename} is not a library source file')
                    dest = target / filename
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    oid = meta.split()[2].decode()
                    data = checked_bytes(lib / filename, lib, oid) if revision == head else git('cat-file', 'blob', oid)
                    dest.write_bytes(data)
        actual, nested = package_config(target, require_toml=explicit_pins is not None)
        require(name == actual and not nested, f'{name} requires its matching standalone library, found {actual}')
        if explicit_pins is not None:
            require(git('rev-parse', 'HEAD').decode().strip() == head and not git('status', '--porcelain'),
                    f'{name} checkout changed while preparing commit {revision}')
        else:
            require(not git('status', '--porcelain', '--', '*.lean', 'lakefile.toml', 'lake-manifest.json', 'lean-toolchain'),
                    f'{name} has uncommitted build inputs')
    return pins


def prepare(request, root, stage, library, verify):
    # Preserve the layout of Lake packages without copying a checkout,
    # untracked files, author notes, credentials, .git or .lake.
    root = root.resolve(strict=True)
    project = stage / request['project']
    entries = {entry['path']: entry for entry in request['inputs']}
    file = Path(request['file'])
    require(str(file) in entries, f'{file} is absent from the build inputs')
    package = next((p for p in file.parents if str(p / 'lakefile.toml') in entries), None)
    require(package is not None, f'{file} has no accepted lakefile.toml')
    for name in ['lake-manifest.json', 'lean-toolchain']:
        require(str(package / name) in entries, f'{package / name} absent at {request["sourceRevision"]}')
    for name, entry in entries.items():
        path = Path(name)
        require(not path.is_absolute() and '..' not in path.parts, f'Invalid source path {name}')
        require(path.suffix == '.lean' or path.name in ('lakefile.toml', 'lake-manifest.json', 'lean-toolchain'),
                f'{name} is not a Lean input')
        require(entry['mode'] in ('100644', '100755'), f'{name} is not a regular source file')
        data = checked_bytes(root / path, root, entry['sha256'])
        if not verify:
            target = project / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)

    lake = project / package
    # The daemon uses only the machine owner's configured checkout.
    pins = stage_libraries(lake, project, stage, library, verify)
    return dict(lake=str(lake), companion=str(file.relative_to(package)), libraries=pins)


if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
        if sys.argv[1] == '--stage-libraries':
            stage, project, lake = [Path(request[key]).resolve(strict=True) for key in ('stage', 'project', 'lake')]
            require(project.parent == stage and lake.is_relative_to(project), 'Lake package is outside the prepared workspace')
            print(json.dumps(stage_libraries(lake, project, stage, request['library'], explicit_pins=request['pins'])))
        else:
            print(json.dumps(prepare(request, Path(sys.argv[1]), Path(sys.argv[2]).resolve(),
                                     sys.argv[3], sys.argv[4] == 'verify')))
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f'Lean build inputs: {error}')
