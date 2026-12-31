"""Read the actual Git tree that Pages will serve, including downloaded sources."""
import base64
import gzip
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import zipfile


HISTORY = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/public-history/scan.py"))
MESSAGE = re.compile(rb"chat\s*#\s*\d+|\bchat\s+\d{5,}\b")
AGENT = re.compile(rb"fleet:[0-9a-f]{8}\b")
NAME = re.compile(rb"\bSkip\b")
# Additional imperatives in dependencies and generated page scripts.
INSTRUCTION = re.compile(rb"Skip (?:semicolon, if any|tooltip subtrees|scrolly images|'e' and sign)\b")
LINE_NOTE = re.compile(rb"(?<!:)//|(?:^|[ \t])(?:[#%]|-- )")
EMBEDDED = re.compile(rb'<script\b[^>]*\btype=["\x27](?:webr-\d+-contents|webr-data|ojs-module-contents|vfs-file)["\x27][^>]*>(.*?)</script>', re.I | re.S)


def attribution(data, at):
    # Search near the name. A minified script can be a single multi-MB
    # line, and a compressed runtime can contain both code and binary data.
    text = data[max(0, at - 100):at + 160].decode(errors="replace")
    if any(pattern.search(text) for pattern in HISTORY["QUOTE"]):
        return True
    if data[at - 1:at + 5] == b"|Skip|":  # syntax highlighter's keyword alternatives
        return False
    if HISTORY["WORD_USE"].match(data[at:at + 100].decode(errors="replace")) or INSTRUCTION.match(data, at):
        return False
    start = max(data.rfind(b"\n", 0, at), data.rfind(b"\0", 0, at)) + 1
    if LINE_NOTE.search(data[start:at]):
        return True
    for opening, closing in [(b"<!--", b"-->"), (b"/*", b"*/")]:
        pos = data.rfind(opening, 0, at)
        if pos >= 0 and data.find(closing, pos, at) < 0 and data.find(b"\0", pos, at) < 0:
            return True
    return False


def check_text(name, data):
    low = data.lower()
    if b"chat" in low and MESSAGE.search(low):
        raise ValueError(f"{name} contains a chat number")
    if b"fleet:" in low and AGENT.search(low):
        raise ValueError(f"{name} contains a Fleet agent ID")
    at = data.find(b"Skip")
    while at >= 0:
        if NAME.match(data, at) and attribution(data, at):
            line = data.count(b"\n", 0, at) + 1
            raise ValueError(f"{name} has an author attribution in a comment at line {line}")
        at = data.find(b"Skip", at + 4)


def check_json(name, data):
    # Unescape source lines in notebook cells and embedded WebR programs.
    def strings(value):
        if isinstance(value, str):
            yield value
        elif isinstance(value, list):
            for item in value:
                yield from strings(item)
        elif isinstance(value, dict):
            for key, item in value.items():
                yield key
                yield from strings(item)
    check_text(name, "\n".join(strings(json.loads(data))).encode())


def check_file(name, data, depth=0):
    if depth > 5:
        raise ValueError(f"{name} exceeds the download nesting limit")
    check_text(name, data)
    suffix = Path(name).suffix.lower()
    if suffix == ".zip" or data.startswith(b"PK\x03\x04"):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            members = archive.infolist()
            if len(members) > 4096 or sum(m.file_size for m in members) > 192 * 1024 * 1024:
                raise ValueError(f"{name} exceeds the handout size limit")
            for member in members:
                check_file(name + "!" + member.filename, archive.read(member), depth + 1)
    elif suffix == ".gz" or data.startswith(b"\x1f\x8b"):
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            content = stream.read(192 * 1024 * 1024 + 1)
        if len(content) > 192 * 1024 * 1024:
            raise ValueError(f"{name} exceeds the compressed file size limit")
        check_file(name.removesuffix(".gz"), content, depth + 1)
    elif suffix in {".html", ".htm"}:
        for block in EMBEDDED.finditer(data):
            payload = base64.b64decode(b"".join(block[1].split()), validate=True)
            check_json(name + " (embedded code)", payload)
    elif suffix in {".ipynb", ".json"}:
        check_json(name, data)


def check_tree(repo, oid, folder=""):
    if not re.fullmatch("[0-9a-f]{40}", oid) or folder not in {"", "_site"}:
        raise ValueError("Expected a full Git object ID and the served directory")
    git = ["git", "--no-replace-objects", "-C", str(repo)]
    listing = subprocess.check_output([*git, "ls-tree", "-rz", "--full-tree", oid, "--", *([folder] if folder else [])])
    seen = set()
    files = 0
    with subprocess.Popen([*git, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as reader:
        for row in listing.split(b"\0")[:-1]:
            header, name = row.split(b"\t", 1)
            mode, kind, blob = header.split()
            name = name.decode()
            if kind != b"blob" or mode not in {b"100644", b"100755"}:
                raise ValueError(f"{name} is not a regular file")
            files += 1
            key = (blob, Path(name).suffix.lower())
            if key in seen:
                continue
            seen.add(key)
            reader.stdin.write(blob + b"\n")
            reader.stdin.flush()
            actual, kind, size = reader.stdout.readline().split()
            body = reader.stdout.read(int(size))
            if actual != blob or kind != b"blob" or len(body) != int(size) or reader.stdout.read(1) != b"\n":
                raise ValueError(f"Could not read the staged bytes of {name}")
            check_file(name, body)
        reader.stdin.close()
        if reader.wait() or not files:
            raise ValueError(f"No complete student tree at {oid}/{folder}")
    return files


if __name__ == "__main__":
    try:
        count = check_tree(*sys.argv[1:])
    except Exception as error:
        sys.exit(f"Publication stopped during the comment check. {error}")
    print(f"Checked {count} Git files including compressed downloads for private comments and IDs", file=sys.stderr)
