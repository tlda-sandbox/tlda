"""Connect rendered notebooks to their checked student handouts."""
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import runpy
import sys
from zipfile import ZipFile

HOME = "static/book/homework"
LIVE = "../site_libs/quarto-contrib/live-runtime/"
PDF = "../../../assets/pdfjs/"
RUNTIME = re.compile(r'<script src="(\.\./site_libs/quarto-contrib/hw-notebook-runtime-[\w.-]+/classroom-notebook.js)" data-hw-notebook="true"></script>')
SOURCE = '<script type="application/x-quarto-qmd" data-hw-notebook-source>'
CONTEXT = '<script type="application/json" id="tlda-deck-r-context">'


def require(ok, message):
    if not ok:
        raise ValueError(message)


class Schedule(HTMLParser):
    """Match the download next to each assignment, including repeated links."""

    def __init__(self, index, prefix):
        super().__init__()
        self.index, self.prefix = index, prefix
        self.pages = set()
        self.current = None
        self.feed(index.read_text())
        self.close()

    def handle_starttag(self, tag, attrs):
        if tag == "td":
            self.current = None
        if tag != "a":
            return
        link = dict(attrs).get("href") or ""
        page = re.fullmatch(re.escape(self.prefix) + r"([\w.-]+)\.html", link)
        if page:
            self.current = page[1]
            self.pages.add(self.current)
        elif self.current and (".zip" in link or "download" in dict(attrs)):
            if link.endswith(".pdf"):
                return
            expected = self.prefix + "handouts/" + self.current + "-handout.zip"
            require(link == expected, f"{self.index} links {self.current} to {link}, expected {expected}")

    def handle_endtag(self, tag):
        if tag == "td":
            self.current = None


def blocks(qmd, engine):
    for block in re.findall(r"^```\{" + engine + r"\}\n(.*?)^```", qmd, re.M | re.S):
        label = re.search(r"^#\|\s*label:\s*([-\w]+)", block, re.M)
        if label and not re.search(r"^#\|\s*eval:\s*false", block, re.M):
            yield label[1], re.sub(r"^#\|.*\n", "", block, flags=re.M).strip()


def shared_setup(course):
    # The course's WebR generator replaces the desktop-only packages.
    generator = course / "bin/generate-shared-code.py"
    text = runpy.run_path(str(generator))["generate"]()
    shared = dict(blocks(text, "webr"))
    return [shared[key + "-webr"] for key in ("load-libraries", "define-colors", "with-seed")]


# The runnable examples need the assignment's definitions and data. Never
# evaluate the whole worksheet, desktop source() calls or answer starters.
SETUP = set("""
    hw8-helpers whi-age-data ca-data hw-covshift-setup load-ca-earnings
    define-scatter-by-group define-bar-layers ca-scatter-with-histograms ca-group-and-covariate-summaries
    define-count-helpers define-raw-and-adjusted-differences hw3-setup
    ca-load-and-lookup general-form-raw-and-1 load-population-and-sample
    define-plot-helpers ggplot-theme hw4-setup ca-fake-pop-setup hw7-setup
    reuse-hw3-simulator define-estimate-ate hw7-plot-helpers load-survey-data
    width-code load-sample load-population binary-search-code define-width-binom
    ga-population ga-homework-sample hw3-vote-history-setup moments-nba-setup
    moments-nba-machinery homework-nsw-data hw6-setup
""".split())


def student_input(archive, stem, shared):
    name = f"{stem}/{stem}.qmd"
    with ZipFile(archive) as z:
        raw = z.read(name)
        require(raw and raw == z.read(name + ".support/baseline.txt"), f"{name} differs from the student baseline")
        source = raw.decode()
        require(not re.search(r"(?im)^\s*(?:::{1,}.*\.(?:callout-)?solution\b|withhold-solutions:\s*false)", source),
                f"{name} contains a solution")
        chunks = shared.copy()
        included = [z.read(path).decode() for path in z.namelist()
                    if path.startswith(stem + "/shared/") and path.endswith(".qmd")]
        for qmd in [*included, source]:
            for label, code in blocks(qmd, "r"):
                if label not in SETUP:
                    continue
                if label == "hw6-setup":
                    code = code.split("for (f in library.files) source(f)\n")[-1].strip()
                if label == "ca-scatter-with-histograms":
                    code = code.split("\nscatter.by.group(")[0]
                code = re.sub(r"^library\(tidyverse\)\s*", "", code, flags=re.M)
                require("source(" not in code, f"Desktop-only setup {label}")
                chunks.append(code)
    return source, chunks


def markup(archive, stem, script, shared, image):
    source, chunks = student_input(archive, stem, shared)
    context = json.dumps(dict(sharedImage=image, chunks=chunks), separators=(",", ":")).replace("<", r"\u003c")
    # HTML parses end tags even in inert script elements. Restore just that
    # delimiter, using textContent, before the notebook opens the draft.
    encoded = source.replace("</script>", r"<\/script>")
    require(r"<\/script>" not in source and not re.search(r"</script\b", encoded, re.I),
            "Ambiguous script delimiter in student source")
    return (f'<script src="{LIVE}live-runtime.js" type="module"></script>'
            f'{CONTEXT}{context}</script>'
            f'{SOURCE}{encoded}</script>'
            r'<script>{const q=document.currentScript.previousElementSibling;'
            r'q.textContent=q.textContent.replaceAll("<\\/script>","<"+"/script>")}</script>'
            f'<script src="{script}" data-hw-notebook="true" data-handout-url="handouts/{archive.name}" '
            f'data-pdfjs-base="{PDF}"></script>')


def notebooks(site, course, prepare=()):
    home = site / HOME
    expected = {p.stem for p in home.glob("*.html")}
    expected.update(p.name.removesuffix("-handout.zip") for p in (home / "handouts").glob("*-handout.zip"))
    for index, prefix in [("static/index.html", "book/homework/"), ("static/book/index.html", "homework/")]:
        expected.update(Schedule(site / index, prefix).pages)
    require(expected, "No homework in the student inventory")
    shared = shared_setup(course)
    runtime = home / LIVE
    data, = runtime.glob("*.data.gz")
    meta = data.name.removesuffix(".data.gz") + ".js.metadata"
    require((runtime / meta).is_file() and (runtime / "live-runtime.js").is_file(), "Incomplete notebook WebR package")
    require(all(any((home / PDF / d).glob("*")) for d in ("cmaps", "standard_fonts", "wasm")), "Missing PDF support files")
    image = dict(dataFile=data.name, metadataFile=meta)
    errors, updates = [], {}
    for stem in sorted(expected):
        page = home / (stem + ".html")
        archive = home / "handouts" / (stem + "-handout.zip")
        try:
            html = page.read_bytes().decode()
            if str(page.relative_to(site)) in prepare:
                raw = RUNTIME.search(html)
                if raw:
                    html = html[:raw.start()] + markup(archive, stem, raw[1], shared, image) + html[raw.end():]
                    updates[page] = html
            missing = [key for key in (SOURCE, CONTEXT, "data-handout-url=", "data-pdfjs-base=") if html.count(key) != 1]
            require(not missing, "missing or repeated " + ", ".join(missing))
            scripts = re.findall(r'<script src="(\.\./site_libs/quarto-contrib/hw-notebook-runtime-[\w.-]+/classroom-notebook.js)" data-hw-notebook="true"', html)
            require(len(scripts) == 1 and (home / scripts[0]).is_file(), "Missing or repeated notebook runtime")
            require(markup(archive, stem, scripts[0], shared, image) in html,
                    "Notebook inputs differ from the student ZIP, PDF path or R setup")
        except (ValueError, KeyError, OSError) as error:
            errors.append(f"{page.name}: {error}")
    require(not errors, f"{len(errors)} of {len(expected)} homework notebooks failed\n" + "\n".join(errors))
    for page, html in updates.items():
        page.write_text(html)
    print(f"Checked {len(expected)} of {len(expected)} homework notebooks against their handouts, "
          f"prepared {len(updates)}", file=sys.stderr)
    return updates


if __name__ == "__main__":
    try:
        notebooks(Path(sys.argv[1]), Path(sys.argv[2]))
    except ValueError as error:
        sys.exit(str(error))
