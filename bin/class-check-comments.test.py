"""Run with python3 -IB bin/class-check-comments.test.py."""
from base64 import b64encode
from gzip import compress
from io import BytesIO
from pathlib import Path
import runpy
import re
import unittest
from zipfile import ZipFile


check = runpy.run_path(str(Path(__file__).with_name("class-check-comments.py")))["check_file"]
publisher = runpy.run_path(str(Path(__file__).with_name("class-publish-check.py")))
help_text = publisher["filter_help"]


def zipped(name, data):
    buf = BytesIO()
    with ZipFile(buf, "w") as archive:
        archive.writestr(name, data)
    return buf.getvalue()


class PublicationChecks(unittest.TestCase):
    def test_private_references(self):
        for value in (b"chat#1", b"CHAT # 123", b"fleet:0123abcd", b"// Skip, 2000-01-01",
                      b"<!-- assigned by Skip -->", b"/*\n For Skip\n */", b"% Skip: review",
                      b"<!-- skip this -->\n# note to Skip"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                check("page.html", value)

    def test_library_code(self):
        for value in (b'const word = "Skip"', b"const names = /A|Skip|B/",
                      b"// Skip the next token", b"start(); // Skip semicolon, if any.",
                      b"// Continue. Skip tooltip subtrees.", b"# Skip if empty",
                      b'// Skip the switch\nlet code = "Skip"', b"const example = 'chat#N'"):
            check("app.js", value)

    def test_compressed_downloads(self):
        check("ok.zip", zipped("a.qmd", b"# A heading\n"))
        for value in (zipped("a.R", b"# for Skip"), zipped("a.zip", zipped("q.qmd", b"chat#2")),
                      zipped("r.gz", compress(b"fleet:000000ab"))):
            with self.assertRaises(ValueError):
                check("files.zip", value)

    def test_encoded_sources(self):
        for name, value in (("a.html", b'<script type="webr-2-contents">' +
                             b64encode(b'{"code":"# note to Skip"}') + b'</script>'),
                            ("a.ipynb", br'{"cells":[{"source":["# chat\u00233"]}]}')):
            with self.assertRaises(ValueError):
                check(name, value)

    def test_no_assignment_solutions_in_the_pinned_release(self):
        page = "static/book/homework/question.html"
        worked = b'<div hidden class="example callout-solution">worked answer</div>'
        check("static/book/decks/example.html", worked, withhold=True)
        check(page, worked)  # unrelated publishers keep their current policy
        suffix = b'path.endsWith("-solutions.html")'
        source = br'file.replace(/\.qmd$/i,".solutions.qmd")'
        for name in ("assets/app-a.js", "tlda/assets/tldraw-b.js", "assets/chunks/reader.mjs"):
            bundle = suffix + b" && " + source
            check(name, bundle, withhold=True)
            for link in (b'open("x-solutions.html")', b'"x.solutions.qmd"'):
                with self.subTest(name=name, link=link), self.assertRaisesRegex(ValueError, "withheld"):
                    check(name, bundle + b" || " + link, withhold=True)
        with self.assertRaisesRegex(ValueError, "withheld"):
            check("static/book/example.js", suffix, withhold=True)
        check(page, b'<div class="callout-answer">Your solution goes here.</div>', withhold=True)
        check("a.zip", zipped("x.qmd.support/baseline.txt", b'output-file: "a-solutions.html"\n::: {.callout-answer}'),
              withhold=True)
        for name, data in [
            (page, worked),
            (page, br'\u003cdiv class=\"solution\"\u003e'),
            ("static/book/exams/x.html", b'&lt;div class=&quot;solution&quot;&gt;'),
            ("app/book/exams/x-solutions.html", b"redirect"),
            ("static/book/homework/x-solutions_files/fig.png", b"figure"),
            ("index.html", b'<a href="a%2Dsolutions.html">answers</a>'),
            ("static/book/search.json", br'[{"href":"homework/a.html","text":"::: {#x .solution}"}]'),
            ("static/book/search.json", br'[{"href":"homework/homework-markov-chebyshev.html"}]'),
            ("a.zip", zipped("x.qmd.support/baseline.txt", b"::: {.callout-solution}")),
            ("a.zip", zipped("x.ipynb", br'{"source":["::: {.\u0073olution}"]}')),
            (page, b'<script type="webr-data">' + b64encode(b'{"code":"::: {.solution}"}') + b'</script>'),
        ]:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "withheld"):
                check(name, data, withhold=True)

    def test_exam_download_withholds_hidden_preface_in_both_copies(self):
        heading = b"withhold-solutions: true\n:::\n\n"
        preface = b'::: {.content-hidden when-meta="withhold-solutions"}\nA hint\n:::\n'
        problem = b"# Problem 1\n::: {.callout-answer}\n:::\n"
        files = ["example.qmd", "example.qmd.support/baseline.txt"]
        buf = BytesIO()
        with ZipFile(buf, "w") as archive:
            for name in files:
                archive.writestr(name, heading + preface + problem)
            archive.writestr("data.txt", b"unchanged")
        omit = publisher["withhold_exam_preface"]
        with ZipFile(BytesIO(omit(buf.getvalue()))) as archive:
            for name in files:
                self.assertEqual(archive.read(name), heading + problem)
            self.assertEqual(archive.read("data.txt"), b"unchanged")
        with self.assertRaisesRegex(ValueError, "Unexpected hidden exam preface"):
            omit(zipped("example.qmd", heading + preface[:-4] + problem))

    def test_only_filter_help_changes(self):
        original = b"or its canonical form (e.g. id:chat#1)."
        for path in ("assets/app-a.js", "tlda/assets/app-b.js"):
            with self.assertRaises(ValueError):
                check(path, original)
            clean = help_text(path, original)
            check(path, clean)
            self.assertEqual(clean, original.replace(b"#1", b"#N"))
            self.assertEqual(help_text(path, b"chat#1"), b"chat#1")
        self.assertEqual(help_text("index.html", original), original)

    def test_only_the_two_pinned_macro_notes_are_removed(self):
        class Policy:
            Hold = ValueError
            PRIVATE = re.compile(b"chat#")

        script = br'''window.__tldaKatexMacros = {
  // chat#1
  // second line
  "\\E": "\\operatorname{E}",
  // chat#2
  "\\p": pairedDelimiter("(", ")"),
}
// public comment'''
        clean = publisher["macro_comments"]
        embedded = b"<script>\n" + script.replace(b"\n", b"\n  ") + b"\n</script>"
        for source in (script, embedded):
            result = clean(Policy, script, source)
            check("app.js", result)
            self.assertEqual(len(source.splitlines()), len(result.splitlines()))
            self.assertIn(b"// public comment", result)
            self.assertEqual([line for line in result.splitlines() if line],
                             [line for line in source.splitlines()
                              if not line.lstrip().startswith((b"// chat#", b"// second"))])
        for changed in (embedded.replace(b"#1", b"#9"), embedded.replace(b"chat#2", b"new"),
                        embedded.replace(b"window.", b"unknown."), b"<pre>" + script + b"</pre>"):
            with self.assertRaises(ValueError):
                clean(Policy, script, changed)


if __name__ == "__main__":
    unittest.main()
