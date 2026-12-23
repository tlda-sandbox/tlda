"""Run with python3 -B tests/drive-read.test.py."""

import hashlib
import io
from pathlib import Path
import runpy
import shlex
import subprocess
import unittest
from unittest.mock import Mock, patch
import zipfile


reader = runpy.run_path(str(Path(__file__).parents[1] / "bin/drive-read"))
search = reader["search"]
download = reader["download"]


class DriveRead(unittest.TestCase):
    def test_local_remote_runs_directly_and_never_falls_back_on_failure(self):
        cfg = Mock()
        cfg.read_text.return_value = '{"remote":"reader"}'
        command = reader["rclone"]
        query = "name contains 'an example'"
        with patch.dict(command.__globals__, CONFIG=cfg), patch("subprocess.run", side_effect=[
                subprocess.CompletedProcess([], 0, b"[]", b""),
                subprocess.CompletedProcess([], 255, b"", b"ERROR: access denied"),
        ]) as run:
            self.assertEqual(command("backend query", query), b"[]")
            with self.assertRaisesRegex(ValueError, "local rclone cat exited 255.*access denied"):
                command("cat")
        self.assertEqual(run.call_count, 2)
        self.assertEqual(run.call_args_list[0].args[0][:5],
                         ["rclone", "backend", "query", "reader:", query])
        self.assertEqual(run.call_args_list[1].args[0][:3], ["rclone", "cat", "reader:"])

    def test_invalid_ssh_host_does_not_select_local_credentials(self):
        cfg = Mock()
        cfg.read_text.return_value = '{"host":"","remote":"reader"}'
        command = reader["rclone"]
        with patch.dict(command.__globals__, CONFIG=cfg), patch("subprocess.run") as run:
            with self.assertRaisesRegex(ValueError, "invalid SSH host"):
                command("cat")
        run.assert_not_called()

    def test_title_is_one_quoted_query_and_content_hits_are_excluded(self):
        run = Mock(return_value=b'[{"name":"unrelated"}]')
        with patch.dict(search.__globals__, rclone=run):
            self.assertEqual(search("Writer's \\ draft"), [])
        operation, query, *options = run.call_args.args
        self.assertEqual(operation, "backend query")
        self.assertEqual(options, ["--drive-root-folder-id", "root"])
        self.assertIn(r"name contains 'Writer\'s \\ draft'", query)
        self.assertIn("trashed = false", query)

    def test_duplicate_selection_checks_size_and_digest(self):
        data = b"one,two\n"
        item = dict(name="Data[1].csv", id="new", parents=["parent"], mimeType="text/csv",
                    size=str(len(data)), md5Checksum=hashlib.md5(data).hexdigest())
        old = dict(item, id="old", size="2")
        cat = Mock(return_value=data)
        with patch.dict(download.__globals__, rclone=cat):
            self.assertEqual(download(item, [item, old]), (item["name"], data))
            args = cat.call_args.args
            self.assertEqual(args[0], "cat")
            self.assertEqual(args[args.index("--include") + 1], r"/Data\[1\].csv")
            self.assertEqual(args[args.index("--min-size") + 1], "8B")
            self.assertEqual(args[args.index("--max-size") + 1], "8B")
            cat.return_value = b"two,one\n"
            with self.assertRaisesRegex(ValueError, "do not match"):
                download(item, [item, old])
            with self.assertRaisesRegex(ValueError, "Indistinguishable"):
                download(item, [item, dict(old, size="8")])
        self.assertEqual(cat.call_count, 2)

    def test_word_keeps_comments_separate_from_paragraphs(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as doc:
            for part, text in [("document", "Main"), ("comments", "Note")]:
                doc.writestr(f"word/{part}.xml", (
                    '<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                    f"<w:r><w:t>{text}</w:t></w:r></w:p>"))
        self.assertEqual(list(reader["word_text"](data.getvalue())), ["Main", "\nComments", "Note"])

    def test_rate_limit_retries_the_read_without_forwarding_partial_output(self):
        cfg = Mock()
        cfg.read_text.return_value = '{"host":"drive.example.org","remote":"reader"}'
        command = reader["rclone"]
        name = "A file's $(title)"
        with patch.dict(command.__globals__, CONFIG=cfg), patch("time.sleep") as wait, \
                patch("subprocess.run", side_effect=[
                    subprocess.CompletedProcess([], 1, b"partial", b"rateLimitExceeded"),
                    subprocess.CompletedProcess([], 0, b"complete", b""),
                ]) as run:
            self.assertEqual(command("cat", "--include", name), b"complete")
        wait.assert_called_once()
        self.assertEqual(run.call_args.args[0][0], "ssh")
        self.assertEqual(shlex.split(run.call_args.args[0][-1])[:5],
                         ["rclone", "cat", "reader:", "--include", name])


if __name__ == "__main__":
    unittest.main()
