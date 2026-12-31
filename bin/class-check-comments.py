"""Read the actual Git tree that Pages will serve, including downloaded sources."""
import base64
import gzip
import html
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
from urllib.parse import unquote
import zipfile


HISTORY = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/public-history/scan.py"))
MESSAGE = re.compile(rb"chat\s*#\s*\d+|\bchat\s+\d{5,}\b")
AGENT = re.compile(rb"fleet:[0-9a-f]{8}\b")
NAME = re.compile(rb"\bSkip\b")
# Additional imperatives in dependencies and generated page scripts.
INSTRUCTION = re.compile(rb"Skip (?:semicolon, if any|tooltip subtrees|scrolly images|'e' and sign)\b")
LINE_NOTE = re.compile(rb"(?<!:)//|(?:^|[ \t])(?:[#%]|-- )")
EMBEDDED = re.compile(rb'<script\b[^>]*\btype=["\x27](?:webr-\d+-contents|webr-data|ojs-module-contents|vfs-file)["\x27][^>]*>(.*?)</script>', re.I | re.S)
WITHHELD = re.compile(r"(?<!\w)solutions?(?:_files/|[.](?:html?|qmd|md|ipynb|zip|pdf)\b)"
                      r"|homework-markov-chebyshev(?:_files/|[.]html\b)", re.I)
ANSWER = re.compile(
    r"""<[\w:-]+\b[^>]*?\sclass\s*=\s*(?:["'][^"']*?(?<![\w-])|)(?:callout-)?solution(?![\w-])"""
    r"""|^[ \t]*:{3,}[ \t]*(?:\{[^\n}]*?\.)?(?:callout-)?solution(?![\w-])"""
    r"""|^\s*withhold-solutions\s*:\s*false\b""", re.I | re.M)


def assignment(name):
    return "!" in name or bool({"homework", "exams"} & set(Path(name).parts))


def check_withheld(name, text, strict):
    # A worked example in a lecture is allowed. A link to a retired
    # answer page or an attachment is out of scope everywhere.
    text = re.sub(r"\\u00([0-9a-fA-F]{2})", lambda m: chr(int(m[1], 16)), text)
    text = unquote(html.unescape(text)).replace(r'\"', '"').replace(r"\'", "'")
    if not re.search(r"solution|markov-chebyshev", text, re.I):
        return
    if re.fullmatch(r"(?:tlda/)?assets/app-[\w-]+\.js", name):
        # book-member-link tests a filename suffix. Keep scanning the
        # whole bundle for actual filenames, including any on this line.
        text = text.replace('.endsWith("-solutions.html")', "")
    if re.fullmatch(r"(?:tlda/)?assets/tldraw-[\w-]+\.js", name):
        # isSolutionFor also compares a suffix, here in source paths.
        text = text.replace(r'.replace(/\.qmd$/i,".solutions.qmd")', "")
    if "!" in name and name.endswith((".qmd", "baseline.txt")):
        text = re.sub(r"""(?m)^output-file:[ \t]*["']?[\w-]+-solutions\.html["']?[ \t]*$""", "", text)
    if WITHHELD.search(text) or (strict and ANSWER.search(text)):
        raise ValueError(f"{name} contains a withheld assignment solution or link")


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


def check_json(name, data, withhold=False):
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
    value = json.loads(data)
    text = "\n".join(strings(value))
    check_text(name, text.encode())
    if withhold:
        if name.endswith("/search.json"):
            for row in value:
                check_withheld(name, "\n".join(strings(row)), assignment(row["href"]))
        else:
            check_withheld(name, text, assignment(name))


def check_file(name, data, depth=0, *, withhold=False):
    if depth > 5:
        raise ValueError(f"{name} exceeds the download nesting limit")
    check_text(name, data)
    suffix = Path(name).suffix.lower()
    if withhold:
        if WITHHELD.search(unquote(name)):
            raise ValueError(f"{name} is a withheld file")
        if suffix in {".html", ".htm", ".txt", ".qmd", ".md", ".yml", ".yaml", ".js", ".r"}:
            if assignment(name) or b"solution" in data.lower() or b"markov-chebyshev" in data.lower() or b"%" in data:
                check_withheld(name, data.decode(errors="replace"), assignment(name))
    if suffix == ".zip" or data.startswith(b"PK\x03\x04"):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            members = archive.infolist()
            if len(members) > 4096 or sum(m.file_size for m in members) > 192 * 1024 * 1024:
                raise ValueError(f"{name} exceeds the handout size limit")
            for member in members:
                check_file(name + "!" + member.filename, archive.read(member), depth + 1, withhold=withhold)
    elif suffix == ".gz" or data.startswith(b"\x1f\x8b"):
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            content = stream.read(192 * 1024 * 1024 + 1)
        if len(content) > 192 * 1024 * 1024:
            raise ValueError(f"{name} exceeds the compressed file size limit")
        check_file(name.removesuffix(".gz"), content, depth + 1, withhold=withhold)
    elif suffix in {".html", ".htm"}:
        for block in EMBEDDED.finditer(data):
            payload = base64.b64decode(b"".join(block[1].split()), validate=True)
            check_json(name + " (embedded code)", payload, withhold)
    elif suffix in {".ipynb", ".json"}:
        check_json(name, data, withhold)


def check_tree(repo, oid, folder="", *, withhold=False):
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
            if withhold and WITHHELD.search(unquote(name)):
                raise ValueError(f"{name} is a withheld file")
            key = (blob, Path(name).suffix.lower(), withhold and (assignment(name), name.endswith("/search.json")))
            if key in seen:
                continue
            seen.add(key)
            reader.stdin.write(blob + b"\n")
            reader.stdin.flush()
            actual, kind, size = reader.stdout.readline().split()
            body = reader.stdout.read(int(size))
            if actual != blob or kind != b"blob" or len(body) != int(size) or reader.stdout.read(1) != b"\n":
                raise ValueError(f"Could not read the staged bytes of {name}")
            check_file(name, body, withhold=withhold)
        reader.stdin.close()
        if reader.wait() or not files:
            raise ValueError(f"No complete student tree at {oid}/{folder}")
    return files


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        withhold = args[-1:] == ["--no-solutions"]
        count = check_tree(*(args[:-1] if withhold else args), withhold=withhold)
    except Exception as error:
        sys.exit(f"Publication stopped during the student file check. {error}")
    extra = " and withheld assignments" if withhold else ""
    print(f"Checked {count} Git files including compressed downloads for private comments and IDs{extra}", file=sys.stderr)
