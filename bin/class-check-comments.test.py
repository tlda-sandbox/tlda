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
