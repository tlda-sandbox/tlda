#!/usr/bin/env python3
"""Pack and restore one closed tlda project on the server, offline.

The operator checks references and stops writers. The transport returns the
downloaded archive and a private object receipt. The receipt identifies
the Drive file without credentials. No global database is modified here.
"""

import argparse
import ctypes
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile


PLAIN_FORMAT = "tlda-project-v1.tar.gz"
ENCRYPTED_FORMAT = PLAIN_FORMAT + ".gpg"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def file_hash(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        h.update(block)
    return h.hexdigest()


def darwin_metadata(path):
    # Python on macOS lacks os.listxattr. Read Spotlight metadata without
    # following links. Refuse ACLs and other attributes that can't round-trip.
    p = os.fsencode(path)
    ctypes.set_errno(0)
    acl = libc.acl_get_link_np(p, 0x100)  # ACL_TYPE_EXTENDED
    if acl:
        libc.acl_free(ctypes.c_void_p(acl))
        raise ValueError(f"Extended access list on {path}")
    require(ctypes.get_errno() == errno.ENOENT, f"Could not verify permissions on {path}")
    count = libc.listxattr(p, None, 0, 1)  # XATTR_NOFOLLOW
    require(0 <= count <= 65536, f"Cannot list attributes on {path}")
    if not count:
        return {}
    names = ctypes.create_string_buffer(count)
    require(libc.listxattr(p, names, count, 1) == count, "Attribute list changed")
    attributes = {}
    for key in names.raw.rstrip(b"\0").split(b"\0"):
        require(key.startswith(b"com.apple.metadata:kMDItem"), f"Unsupported attribute on {path}")
        size = libc.getxattr(p, key, None, 0, 0, 1)
        require(0 <= size <= 65536, f"Cannot read attribute on {path}")
        buf = ctypes.create_string_buffer(size)
        require(libc.getxattr(p, key, buf, size, 0, 1) == size, "Attribute changed")
        attributes[key.decode()] = buf.raw.hex()
    return attributes


def metadata(path, root, volume, group):
    s = path.lstat()
    name = str(path.relative_to(root))
    require(s.st_dev == volume and s.st_uid == os.getuid() and s.st_gid == group
            and not (s.st_mode & 0o7000) and not getattr(s, "st_flags", 0),
            f"Unsupported volume, owner, mode or flags on {name}")
    entry = dict(path=name, mode=stat.S_IMODE(s.st_mode), mtimeNs=s.st_mtime_ns,
                 uid=s.st_uid, gid=s.st_gid)
    if sys.platform == "darwin":
        attributes = darwin_metadata(path)
        if attributes:
            entry["spotlight"] = attributes
    else:
        require(not os.listxattr(path, follow_symlinks=False), f"Extended attributes on {name}")
    if stat.S_ISDIR(s.st_mode):
        entry.update(kind="dir")
    elif stat.S_ISREG(s.st_mode) and s.st_nlink == 1:
        with path.open("rb") as stream:
            entry.update(kind="file", size=s.st_size, sha256=file_hash(stream))
    elif stat.S_ISLNK(s.st_mode) and s.st_nlink == 1:
        target = os.readlink(path)
        require(not os.path.isabs(target) and root in path.resolve().parents,
                f"External link at {name}")
        entry.update(kind="link", target=target)
    else:
        raise ValueError(f"Special file or hard link at {name}")
    return entry


def git_refs(root):
    refs = {}
    for rel in (".source-lifecycle/git", "shadow-repo/.git"):
        repo = root / rel
        if not repo.exists():
            continue
        require(repo.is_dir() and not repo.is_symlink() and
                not (repo / "objects/info/alternates").exists(), f"Nonlocal Git store {rel}")
        result = subprocess.run(["git", "--no-optional-locks", "--git-dir", str(repo),
                                 "for-each-ref", "--format=%(refname) %(objectname)"],
                                check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        require(not result.stderr, f"Git reported a problem reading {rel}")
        refs[rel] = dict(head=(repo / "HEAD").read_text().strip(),
                         refs=result.stdout.decode().splitlines())
    return refs


def manifest(root, name):
    entries = []
    volume = root.stat().st_dev
    group = root.parent.stat().st_gid

    def visit(path):
        entry = metadata(path, root, volume, group)
        entries.append(entry)
        if entry["kind"] == "dir":
            for child in sorted(path.iterdir()):
                visit(child)
    visit(root)
    return encode(dict(version=1, project=name, git=git_refs(root), entries=entries))


def compare_tree(raw, root, project, error):
    actual = manifest(root, project)
    if raw == actual:
        return
    left, right = json.loads(raw), json.loads(actual)
    for a, b in zip(left["entries"], right["entries"]):
        if a != b:
            changed = [k for k in a if a[k] != b.get(k)]
            raise ValueError(f"{error} at {a['path']} ({', '.join(changed)})")
    raise ValueError(f"{error} (entry count or Git refs)")


def write_tar(stream, root, raw):
    with tarfile.open(fileobj=stream, mode="w|gz") as tar:
        header = tarfile.TarInfo("manifest.json")
        header.size = len(raw)
        tar.addfile(header, io.BytesIO(raw))
        for item in json.loads(raw)["entries"]:
            if item["kind"] == "file":
                with (root / item["path"]).open("rb") as src:
                    header = tarfile.TarInfo(item["path"])
                    header.size = item["size"]
                    tar.addfile(header, src)


def pack(root, archive, recipient, plain):
    if not plain:
        require(re.fullmatch(r"[a-fA-F0-9]{40}|[a-fA-F0-9]{64}", recipient or ""),
                "A full recipient fingerprint is required")
    raw = manifest(root, root.name)
    with archive.open("xb") as output:
        try:
            if plain:
                write_tar(output, root, raw)
            else:
                gpg = ["gpg", "--no-options", "--batch", "--quiet", "--no-tty", "--no-auto-key-retrieve",
                       "--compress-algo", "none", "--encrypt", "--recipient", recipient]
                with subprocess.Popen(gpg, stdin=subprocess.PIPE, stdout=output) as proc:
                    with proc.stdin:
                        write_tar(proc.stdin, root, raw)
                    require(proc.wait() == 0, "GPG encryption failed")
            os.fsync(output.fileno())
            require(raw == manifest(root, root.name), "Project changed during packing")
        except BaseException:
            archive.unlink()
            raise
    with archive.open("rb") as stream:
        return dict(project=root.name, format=PLAIN_FORMAT if plain else ENCRYPTED_FORMAT,
                    bytes=archive.stat().st_size,
                    sha256=file_hash(stream), manifestSha256=hashlib.sha256(raw).hexdigest())


def unpack(stream, dest, name, receipt):
    # Never extract tar names, modes, links or devices. The manifest pins
    # the entire tree, including empty directories and the order of files.
    with tarfile.open(fileobj=stream, mode="r|gz") as tar:
        members = iter(tar)
        first = next(members)
        require(first.name == "manifest.json" and first.isreg() and first.size <= 64 << 20,
                "Missing or oversized project manifest")
        raw = tar.extractfile(first).read()
        require(hashlib.sha256(raw).hexdigest() == receipt["manifestSha256"],
                "Manifest digest mismatch")
        data = json.loads(raw)
        require(data["version"] == 1 and data["project"] == name, "Wrong project or version")
        items = data["entries"]
        require(items[0]["path"] == "." and items[0]["kind"] == "dir", "Missing root")
        paths = {Path("."): "dir"}
        for item in items[1:]:
            rel = Path(item["path"])
            require(not rel.is_absolute() and ".." not in rel.parts and rel not in paths
                    and paths.get(rel.parent) == "dir" and str(rel) == item["path"],
                    "Unsafe archive path")
            paths[rel] = item["kind"]
            path = dest / rel
            if item["kind"] == "dir":
                path.mkdir()
            elif item["kind"] == "file":
                member = next(members)
                require(member.isreg() and member.name == str(rel)
                        and member.size == item["size"], "Mismatched archive member")
                with path.open("xb") as output:
                    shutil.copyfileobj(tar.extractfile(member), output)
                    output.flush()
                    os.fsync(output.fileno())
            else:
                require(item["kind"] == "link" and not os.path.isabs(item["target"])
                        and dest in (path.parent / item["target"]).resolve().parents,
                        "Unsupported archive entry or external link")
        require(next(members, None) is None, "Unexpected archive member")
    for item in reversed(items):
        path = dest / item["path"]
        if item["kind"] == "link":
            path.symlink_to(item["target"])
            if hasattr(os, "lchmod"):
                os.lchmod(path, item["mode"])
        else:
            path.chmod(item["mode"])
        for key, value in item.get("spotlight", {}).items():
            require(sys.platform == "darwin" and key.startswith("com.apple.metadata:kMDItem")
                    and "\0" not in key, "Unsupported restore attribute")
            data = bytes.fromhex(value)
            require(libc.setxattr(os.fsencode(path), key.encode(), data, len(data), 0, 1) == 0,
                    f"Failed to restore attribute on {item['path']}")
        os.utime(path, ns=(item["mtimeNs"], item["mtimeNs"]), follow_symlinks=False)
    return raw


def readback(archive, dest, name, receipt):
    with archive.open("rb") as source:
        require(os.fstat(source.fileno()).st_size == receipt["bytes"]
                and file_hash(source) == receipt["sha256"], "Archive size or digest mismatch")
        source.seek(0)
        plain = receipt["format"] == PLAIN_FORMAT
        require((os.pread(source.fileno(), 3, 0) == b"\x1f\x8b\x08") == plain,
                f"Archive bytes do not match receipt format {receipt['format']}")
        if plain:
            raw = unpack(source, dest, name, receipt)
        else:
            with subprocess.Popen(["gpg", "--no-options", "--batch", "--quiet", "--no-tty",
                                   "--no-auto-key-retrieve", "--decrypt"],
                                  stdin=source, stdout=subprocess.PIPE) as proc:
                with proc.stdout:
                    raw = unpack(proc.stdout, dest, name, receipt)
                    while proc.stdout.read(65536):
                        pass
                require(proc.wait() == 0, "GPG verification failed")
    compare_tree(raw, dest, name, "Restored project differs from archive")
    return raw


libc = ctypes.CDLL(None, use_errno=True)
if sys.platform == "darwin":
    libc.acl_get_link_np.restype = ctypes.c_void_p


def exchange(a, b):
    # A crash always leaves an entire directory at the canonical path.
    # No fallback to two separate renames with a missing-project window.
    if sys.platform == "darwin":
        result = libc.renamex_np(os.fsencode(a), os.fsencode(b), 2)  # RENAME_SWAP
    else:
        result = libc.renameat2(-100, os.fsencode(a), -100, os.fsencode(b), 2)
    if result:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def project_record(root):
    path = root / "project.json"
    require(not path.is_symlink(), "Linked project metadata")
    record = json.loads(path.read_bytes())
    require(record.get("name") == root.name and record.get("archived") is True,
            "Only an already archived project under its exact name is eligible")
    return record


def check_receipt(receipt):
    require(isinstance(receipt, dict) and set(receipt) == {
        "archiveId", "driveFileId", "webViewLink", "format", "sha256", "bytes", "manifestSha256",
    }, "Incomplete or unexpected fields in private Drive receipt")
    require(receipt["format"] in (PLAIN_FORMAT, ENCRYPTED_FORMAT), "Unsupported project archive format")
    file_id = receipt["driveFileId"]
    require(isinstance(file_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,256}", file_id)
            and receipt["webViewLink"] == f"https://drive.google.com/file/d/{file_id}/view",
            "Drive file ID and owner link must identify the same file")
    require(isinstance(receipt["archiveId"], str)
            and re.fullmatch(r"[A-Za-z0-9_-]{1,256}", receipt["archiveId"])
            and type(receipt["bytes"]) is int and receipt["bytes"] > 0
            and all(isinstance(receipt[k], str) and re.fullmatch(r"[0-9a-f]{64}", receipt[k])
                    for k in ("sha256", "manifestSha256")),
            "Expected an opaque archive ID, byte count and SHA-256 digests")


def run(args):
    root = args.project.absolute()
    require(root == root.resolve(strict=True) and root.is_dir(), "Noncanonical project directory")
    if args.action != "receipt":
        archive = args.archive.absolute()
        require(root not in archive.resolve().parents and not archive.is_symlink(),
                "Archive must be separate from the project")
    project = project_record(root)
    restoring = args.action in ("restore", "receipt")
    require(("offloaded" in project) == restoring, "Project is in the wrong offload state")
    if args.action == "pack":
        return pack(root, archive, args.recipient, args.plain_private_drive)
    if restoring:
        receipt = project.pop("offloaded")
        require(list(root.iterdir()) == [root / "project.json"], "Unexpected local files")
    else:
        receipt = json.loads(args.receipt.read_bytes())
        require(isinstance(receipt, dict) and receipt.pop("project", None) == root.name,
                "Wrong receipt project")
    check_receipt(receipt)
    if args.action == "receipt":
        return dict(project=root.name, **receipt)
    changing = args.action in ("offload", "restore")
    require(not changing or args.offline, "Directory exchange requires stopped writers")
    # Outside the registry, on the same volume. If a swap is interrupted,
    # preserve the displaced tree for the operator instead of deleting it.
    scratch = Path(tempfile.mkdtemp(prefix=".project-restore-", dir=root.parent.parent))
    staged = scratch / root.name
    staged.mkdir()
    changing_paths = False
    retained = False
    try:
        raw = readback(archive, staged, root.name, receipt)
        require(project_record(staged) == project, "Project metadata changed")
        if restoring:
            require(project_record(root) == dict(project, offloaded=receipt)
                    and list(root.iterdir()) == [root / "project.json"], "Marker changed")
        else:
            require(raw == manifest(root, root.name), "Live project differs from verified archive")
        if changing:
            if not restoring:
                shutil.rmtree(staged)
                staged.mkdir()
                with (staged / "project.json").open("xb") as marker:
                    marker.write(encode(dict(project, offloaded=receipt)))
                    marker.flush()
                    os.fsync(marker.fileno())
            changing_paths = True
            exchange(root, staged)
            try:
                live, closed = (root, staged) if restoring else (staged, root)
                require(project_record(closed) == dict(project, offloaded=receipt)
                        and list(closed.iterdir()) == [closed / "project.json"]
                        and raw == manifest(live, root.name), "Post-exchange check failed")
            except BaseException:
                exchange(root, staged)
                raise
            retained = not restoring and args.retain_original
            changing_paths = False
        result = dict(project=root.name, action=args.action, verified=True, **receipt)
        if retained:
            result["retainedOriginal"] = str(staged)
        return result
    finally:
        if changing_paths:
            print(f"Interrupted directory exchange. Preserved {scratch}", file=sys.stderr)
        elif not retained:
            shutil.rmtree(scratch)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    for action in ("pack", "verify", "offload", "receipt", "restore"):
        cmd = actions.add_parser(action, allow_abbrev=False)
        cmd.add_argument("--project", type=Path, required=True)
        if action != "receipt":
            cmd.add_argument("--archive", type=Path, required=True)
        if action == "pack":
            protection = cmd.add_mutually_exclusive_group(required=True)
            protection.add_argument("--recipient", help="Full GPG recipient fingerprint")
            protection.add_argument("--plain-private-drive", action="store_true",
                                    help="Unencrypted tar.gz for approved non-sensitive projects on owner-only Drive")
        elif action in ("verify", "offload"):
            cmd.add_argument("--receipt", type=Path, required=True)
        if action == "offload":
            cmd.add_argument("--retain-original", action="store_true",
                             help="Keep the displaced project for rollback until service checks pass")
        if action in ("offload", "restore"):
            cmd.add_argument("--offline", action="store_true", help="Confirm all project writers are stopped")
    print(json.dumps(run(parser.parse_args())))
