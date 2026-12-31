"""Check the assembled student tree and bind it to the Pages upload."""
from collections import Counter
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
from types import ModuleType
from zipfile import ZipFile

WORKFLOW = ".github/workflows/pages.yml"
PIN = re.compile(rb"(?m)^([ \t]+STUDENT_SHA256: ')[0-9a-f]{64}(')$")


def git(site, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", str(site), *args])


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def regular(site, name):
    path = site / name
    require(path.is_file() and path.resolve() == path and path.stat().st_nlink == 1,
            f"Missing, linked or redirected file {name}")
    return path


def load_policy(site, course=None):
    # The private checker, allowlist and approved workflow do not travel
    # with the student files. Never import Python from the publication.
    config = Path(os.environ.get("TLDA_CONFIG_DIR", Path.home() / ".config/tlda"))
    settings = json.loads(Path(os.environ.get("CLASS_PUBLISH_CONFIG", config / "class-publish.json")).read_text())
    tools, policy, headers = (Path(settings[key]).resolve(strict=True) for key in ("tools", "policy", "headers"))
    course = Path(course or settings["course"]).resolve(strict=True)
    require(all(site != p and site not in p.parents for p in (tools, policy, headers, course)),
            "Private course checks must be outside the publication")
    for name, path in (("course_release", regular(tools, "course_release.py")),
                       ("private_gate", regular(tools, "private_gate.py")),
                       ("course_headers", regular(headers.parent, headers.name))):
        module = sys.modules[name] = ModuleType(name)
        module.__file__ = str(path)
        exec(compile(path.read_bytes(), str(path), "exec"), module.__dict__)
    return (sys.modules["course_release"], sys.modules["private_gate"], policy,
            tools / "controls", sys.modules["course_headers"].reviewed_headers, course)


def check_deck_pages(course, site):
    # Read expectations from the same course snapshot that supplied the decks.
    # Never execute a checker from inside the student tree.
    checker = regular(course, "bin/check-deck-pages.py")
    book = site / "static/book"
    result = subprocess.run([sys.executable, "-B", checker, book], cwd=course, stdout=sys.stderr)
    require(result.returncode == 0, f"{checker} exited {result.returncode} checking {book}")


def macro_comments(release, source, data):
    # Some pages include just the JavaScript, without the TeX header.
    # Only blank the two full-line runs from the pinned macro source.
    anchors = {rb'"\\E": "\\operatorname{E}",', rb'"\\p": pairedDelimiter("(", ")"),'}

    def runs(lines):
        found = {}
        for end, line in enumerate(lines):
            anchor = line.strip()
            if anchor not in anchors:
                continue
            start = end
            while start and lines[start - 1].lstrip().startswith(b"//"):
                start -= 1
            if not release.PRIVATE.search(b"".join(lines[start:end])):
                continue
            if anchor in found:
                raise release.Hold("duplicate macro comment")
            found[anchor] = (start, end, [s.strip() for s in lines[start:end]])
        return found

    marker = b"window.__tldaKatexMacros = {"
    if marker not in source:
        raise release.Hold("unrecognized macro script")
    if data != source:
        scripts = [m for m in re.finditer(rb"<script\b[^>]*>.*?</script>", data, re.S)
                   if marker in m[0]]
        if len(scripts) != 1:
            raise release.Hold("expected one embedded macro script")
        before, script, after = data[:scripts[0].start()], scripts[0][0], data[scripts[0].end():]
    else:
        before, script, after = b"", data, b""
    expected = runs(source.splitlines(keepends=True))
    lines = script.splitlines(keepends=True)
    actual = runs(lines)
    if actual.keys() != anchors or expected.keys() != anchors:
        raise release.Hold("incomplete macro comments")
    for key, (start, end, text) in actual.items():
        if text != expected[key][2]:
            raise release.Hold("macro comments differ from the course revision")
        for pos in range(start, end):
            lines[pos] = re.sub(rb"[^\r\n]+", b"", lines[pos])
    return before + b"".join(lines) + after


def withhold_exam_preface(data):
    # Quarto hides the explanation above the first problem in the HTML.
    # A student opening the QMD (or its identical baseline) can still read it.
    opening = b'::: {.content-hidden when-meta="withhold-solutions"}'
    pattern = re.compile(rb"(?m)^" + re.escape(opening) + rb"\n[^\n]+\n:::\n")
    result = BytesIO()
    with ZipFile(BytesIO(data)) as source, ZipFile(result, "w") as target:
        for item in source.infolist():
            body = source.read(item)
            if item.filename.endswith((".qmd", ".qmd.support/baseline.txt")) and opening in body:
                body, count = pattern.subn(b"", body)
                require(count == 1 and opening not in body, "Unexpected hidden exam preface")
            target.writestr(item, body)
    return result.getvalue()


def clean_member(release, headers, name, data, stats, course):
    if name.lower().endswith(".r"):
        data = release.source_notes(data)
    try:
        cleaned = release.sanitize(name, data, stats)
        if name.startswith("static/book/exams/handouts/") and name.endswith("-handout.zip"):
            return withhold_exam_preface(cleaned)
        return cleaned
    except release.Hold:
        # The normal checks still run on the cleaned bytes.
        if not release.PRIVATE.search(data):
            raise
        if name.endswith(".html"):
            try:
                cleaned = headers(data)
            except AssertionError:
                cleaned = macro_comments(release, regular(course, "katex-assets/macros.js").read_bytes(), data)
        elif name.endswith("/katex-assets/macros.js"):
            cleaned = macro_comments(release, regular(course, "katex-assets/macros.js").read_bytes(), data)
        else:
            raise
        return release.sanitize(name, cleaned, stats)


def filter_help(name, data):
    # The reviewed bundle cleaner uses 1 in the filter help. Keep the
    # syntax example without giving readers a literal message reference.
    if re.fullmatch(r"(?:tlda/)?assets/app-[\w-]+\.js", name):
        return data.replace(b"or its canonical form (e.g. id:chat#1).",
                            b"or its canonical form (e.g. id:chat#N).")
    return data


def checked_comments(site, tree, *, withhold=False):
    checker = Path(__file__).with_name("class-check-comments.py")
    args = [sys.executable, "-I", "-B", checker, site, tree]
    if withhold:
        args.append("--no-solutions")
    result = subprocess.run(args, stdout=sys.stderr)
    require(result.returncode == 0, f"Student file check exited {result.returncode} for Git tree {tree}")
    return tree


def separate_deck_runtime(data, reader):
    # Quarto sometimes places page-wide runtime tags inside the last
    # empty Library slide. Move only the exact footer also present in
    # the reading view. The ordinary policy still checks both payloads.
    heading = (b'<section id="library" class="title-slide slide level1 library center"'
               b' data-visibility="hidden">\n<h1>Library</h1>')
    before, marker, rest = data.partition(heading)
    footer, end, after = rest.partition(b"</section>")
    if not marker or not end or not re.fullmatch(
        rb'\s*<script type="webr-data">[A-Za-z0-9+/=\s]+</script>\s*'
        rb'<script type="ojs-module-contents">[A-Za-z0-9+/=\s]+</script>\s*'
        rb'<div id="exercise-loading-indicator" class="exercise-loading-indicator d-none d-flex align-items-center gap-2">\s*'
        rb'<div id="exercise-loading-status" class="d-flex gap-2">\s*</div>\s*'
        rb'<div class="spinner-grow spinner-grow-sm">\s*</div>\s*</div>\s*'
        rb'<script type="vfs-file">\s*W10=\s*</script>\s*', footer):
        return data
    require(reader.count(footer.strip()) == 1, "Deck runtime differs from the reading view")
    return before + marker + end + footer + after


def legacy_deck_data(site):
    # The standalone decks predate book/. Their embedded WebR loader
    # walks up from static/decks/, so it cannot see book/site_libs/.
    libs = Path("site_libs/quarto-contrib/live-runtime")
    source = Path("static/book") / libs
    if not (site / "static/decks").is_dir() or not (site / source).is_dir():
        return []
    added = []
    for data in sorted((site / source).glob("*.data.gz")):
        for filename in [data.name, data.name.removesuffix(".data.gz") + ".js.metadata"]:
            payload = regular(site, source / filename).read_bytes()
            target = Path("static") / libs / filename
            path = site / target
            require(path.resolve() == path, f"Redirected runtime destination {target}")
            if path.exists():
                require(regular(site, target).read_bytes() == payload, f"Conflicting WebR file {target}")
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as output:
                output.write(payload)
            added.append(str(target))
    return added


def checked_tree(site, mode, course=None, prepare=()):
    require(git(site, "rev-parse", "--show-toplevel").decode().strip() == str(site),
            "Publication checkout is not the Git root")
    tracked = git(site, "ls-tree", "-z", "--name-only", "HEAD", "--", WORKFLOW)
    original = git(site, "show", "HEAD:" + WORKFLOW) if tracked else b""
    # Other courses keep their existing publication behavior.
    if b"STUDENT_SHA256" not in original:
        if mode != "served":
            subprocess.run([sys.executable, "-B", "check-published-tree.py", "--site-dir", "static"],
                           check=True, cwd=site, stdout=sys.stderr)
        return checked_comments(site, git(site, "write-tree").decode().strip())

    release, gate, policy, controls, headers, course = load_policy(site, course)
    require(gate.controls(controls)[gate.ALLOW] == b"", "The assignment solution allowlist must be empty")
    workflow = regular(site, WORKFLOW)
    template = regular(policy, "standard.yml").read_bytes()
    require(len(PIN.findall(template)) == 1 and len(PIN.findall(original)) == 1
            and PIN.sub(rb"\1\2", template) == PIN.sub(rb"\1\2", original)
            and workflow.read_bytes() == original,
            "Pages workflow differs from the reviewed template or was edited during staging")
    require(not git(site, "diff", "--name-only", "-z") and not git(site, "ls-files", "--others", "-z"),
            "Publication includes unstaged or untracked files")
    if mode == "inventory" and course is not None:
        added = legacy_deck_data(site)
        if added:
            git(site, "--literal-pathspecs", "add", "--", *added)
    changed = set(git(site, "diff", "--cached", "--name-only", "--no-renames", "-z").decode().split("\0"))
    require(WORKFLOW not in changed, "Workflow already changed in the index")
    names = git(site, "ls-files", "-z").decode().split("\0")[:-1]
    require(len({name.casefold() for name in names}) == len(names), "Ambiguous publication paths")
    names.remove(WORKFLOW)
    for name in names:
        require("_library" not in Path(name).parts, f"Private library file in publication: {name}")
    stats, hashes, updates = Counter(), {}, {}
    for name in names:
        try:
            path = regular(site, name)
            require(release.allowed(name) and path.name not in gate.PINS, "Non-student file")
            data = path.read_bytes()
            clean = data
            if name in changed:
                if mode == "inventory" and re.fullmatch(r"static/book/decks/[\w-]+\.html", name) and b'id="library"' in data:
                    reader = Path("static/book/readers/decks") / path.name
                    if (site / reader).is_file():
                        clean = separate_deck_runtime(data, regular(site, reader).read_bytes())
                clean = clean_member(release, headers, name, clean, stats, course)
            clean = filter_help(name, clean)
            release.check_member(name, clean, stats)
            if path.suffix.lower() == ".json":
                release.protect(json.dumps(json.loads(clean, object_pairs_hook=release.unique_keys),
                                           ensure_ascii=False).encode())
            hashes[name] = sha256(clean).digest()
            if data != clean:
                updates[name] = clean
        except release.Hold as error:
            raise ValueError(f"{name} failed the student check ({error})") from None
        except Exception as error:
            raise ValueError(f"{name} failed the student check ({type(error).__name__})") from None

    for name, data in updates.items():
        regular(site, name).write_bytes(data)
    try:
        # Only newly rendered homework pages are eligible for assembly. Use
        # the student archives after cleaning. Verify the finished files in
        # every mode, including link-only updates and existing notebooks.
        notebooks = runpy.run_path(str(Path(__file__).with_name("class-homework-notebooks.py")))["notebooks"]
        if prepare:
            require(mode != "links" and set(prepare) <= hashes.keys(), "Unexpected homework page selection")
            for page in notebooks(site, course, prepare):
                name = page.relative_to(site).as_posix()
                data = regular(site, name).read_bytes()
                release.check_member(name, data, stats)
                hashes[name] = sha256(data).digest()
                updates[name] = data
        notebooks(site, course)
        check_deck_pages(course, site)
        gate.policy(controls, site)
        digest = release.fingerprint(hashes)
        objects = gate.inventory(((n, regular(site, n).read_bytes()) for n in names), digest)
        packaged = PIN.sub(lambda m: m[1] + digest.encode() + m[2], template)
        if packaged != original:
            workflow.write_bytes(packaged)
        git(site, "--literal-pathspecs", "add", "--", WORKFLOW, *updates)
        tree = git(site, "write-tree").decode().strip()
        listing = gate.git_snapshot(site, tree)
        rows = [row for row in listing.split(b"\0") if row and not row.endswith(b"\t" + WORKFLOW.encode())]
        gate.match_git(b"\0".join(rows), objects)
        require(git(site, "show", tree + ":" + WORKFLOW) == packaged,
                "Staged workflow differs from the reviewed upload")
        require(not git(site, "diff", "--name-only", "-z") and not git(site, "ls-files", "--others", "-z"),
                "Publication files changed during checks")
    except release.Hold as error:
        raise ValueError(str(error)) from None
    checked_comments(site, tree, withhold=True)
    print(f"Verified {len(objects)} student files, {len(updates)} cleaned, "
          f"STUDENT_SHA256 {digest}, Git tree {tree}", file=sys.stderr)
    return tree


if __name__ == "__main__":
    try:
        root, mode, *args = sys.argv[1:]
        course = args[0] or None if args else None
        prepare = args[1:]
        require(mode in {"served", "links", "inventory"}, "Unknown publication path")
        print(checked_tree(Path(root).resolve(strict=True), mode, course, prepare))
    except Exception as error:
        print(f"Course release stopped before push. {error}", file=sys.stderr)
        sys.exit(1)
