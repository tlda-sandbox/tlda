"""Run with python3 -B tests/project-offload.test.py. All keys and files are disposable."""

import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tarfile
import tempfile
import unittest


CLI = Path(__file__).resolve().parents[1] / "bin/project-offload.py"


def inventory(root):
    def record(p):
        s = p.lstat()
        payload = (os.readlink(p) if p.is_symlink() else
                   None if p.is_dir() else hashlib.sha256(p.read_bytes()).hexdigest())
        return s.st_uid, s.st_gid, s.st_mode, s.st_mtime_ns, payload
    return {p.relative_to(root): record(p) for p in [root, *root.rglob("*")]}


class Offload(unittest.TestCase):
    def test_private_drive(self):
        self.round_trip(plain=True)

    def test_encrypted(self):
        self.round_trip(plain=False)

    def round_trip(self, plain):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch).resolve()
            project = root / "projects" / "closed-copy"
            keys = root / "keys"
            keys.mkdir(mode=0o700)
            env = dict(os.environ, GNUPGHOME=str(keys), GIT_CONFIG_GLOBAL=os.devnull,
                       GIT_CONFIG_NOSYSTEM="1")

            def run(*args, fail=None):
                r = subprocess.run(args, capture_output=True, env=env, text=True, timeout=30)
                if fail is not None:
                    self.assertNotEqual(r.returncode, 0)
                    self.assertIn(fail, r.stderr)
                else:
                    self.assertEqual(r.returncode, 0, r.stderr)
                    return r.stdout

            if plain:
                protection = ("--plain-private-drive",)
            else:
                run("gpg", "--batch", "--pinentry-mode", "loopback", "--passphrase", "",
                    "--quick-generate-key", "Test <test@example.invalid>", "rsa2048", "encr", "1d")
                fp = next(l.split(":")[9] for l in run("gpg", "--with-colons", "--list-keys")
                          .splitlines() if l.startswith("fpr:"))
                protection = ("--recipient", fp)
            archive, receipt = root / "archive", root / "receipt.json"
            state = project / "project.json"
            project.mkdir(parents=True)
            state.write_text(json.dumps(dict(name=project.name, archived=True, pages=1)))
            for d in ["source", "output", "empty", "history/shadow-abcd123/quarto"]:
                (project / d).mkdir(parents=True)
            doc = project / "source/démo.qmd"
            doc.write_text("Distinct example text.\n")
            doc.chmod(0o600)
            (project / "output/index.html").write_text("<p>accepted</p>")
            (project / "history/shadow-abcd123/quarto/image.svg").write_text("<svg/>")
            (project / "source/local-link").symlink_to(doc.name)
            git = ("git", "-C", str(project / "shadow-repo"))
            run("git", "init", "-q", str(project / "shadow-repo"))
            run(*git, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                "commit", "-qm", "accepted", "--allow-empty")
            run("git", "clone", "--no-local", "--bare", "-q", str(project / "shadow-repo"),
                str(project / ".source-lifecycle/git"))
            run(*git, "update-ref", "refs/tlda/built/demo", "HEAD")

            def invoke(action, *args, fail=None):
                return run(sys.executable, "-B", str(CLI), action, "--project", project,
                           "--archive", archive, *args, fail=fail)

            try:
                invoke("pack", fail="required")
                invoke("pack", "--recipient", "1" * 40, "--plain-private-drive",
                       fail="not allowed with argument")
                self.assertFalse(archive.exists())
                outside = project / "external-link"
                outside.symlink_to("../../elsewhere")
                invoke("pack", *protection, fail="External link")
                outside.unlink()
                if sys.platform == "darwin":
                    access = project / "with-acl"
                    access.touch()
                    run("chmod", "+a", "everyone deny execute", access)
                    invoke("pack", *protection, fail="Extended access list")
                    access.unlink()
                    spotlight = "com.apple.metadata:kMDItemTextContentLanguage"
                    run("xattr", "-wx", spotlight, "0011AA00FF", doc)
                # An unknown recipient cannot leave an apparently valid object.
                if not plain:
                    invoke("pack", "--recipient", "1" * 40, fail="GPG encryption failed")
                self.assertFalse(archive.exists())
                baseline = inventory(project)
                result = json.loads(invoke("pack", *protection))
                formats = ("tlda-project-v1.tar.gz.gpg", "tlda-project-v1.tar.gz")
                self.assertEqual(result["format"], formats[plain])
                self.assertEqual(archive.stat().st_mode & 0o777, 0o600)
                self.assertEqual(result["sha256"], hashlib.sha256(archive.read_bytes()).hexdigest())
                if plain:
                    with tarfile.open(archive, "r:gz") as tar:
                        raw = tar.extractfile("manifest.json").read()
                        self.assertEqual(hashlib.sha256(raw).hexdigest(), result["manifestSha256"])
                        self.assertEqual(tar.extractfile(str(doc.relative_to(project))).read(), doc.read_bytes())
                else:
                    self.assertNotIn(doc.read_bytes(), archive.read_bytes())
                flags = ("--receipt", receipt)
                verified = dict(result, archiveId="a" * 32, driveFileId="example_file-id",
                                webViewLink="https://drive.google.com/file/d/example_file-id/view")
                for change, reason in [
                    ({"project": "other"}, "Wrong receipt project"),
                    ({"format": "unknown"}, "Unsupported project archive format"),
                    ({"format": formats[not plain]}, "do not match receipt format"),
                    ({"manifestSha256": "0" * 64}, "Manifest digest mismatch"),
                    ({"driveFileId": "swapped-file"}, "Drive file ID"),
                    ({"webViewLink": "https://example.invalid/file/d/example_file-id/view"}, "Drive file ID"),
                    ({"webViewLink": verified["webViewLink"] + "?extra=1"}, "Drive file ID"),
                    ({"driveFileId": "a/b", "webViewLink": "https://drive.google.com/file/d/a/b/view"},
                     "Drive file ID"),
                ]:
                    receipt.write_text(json.dumps(dict(verified, **change)))
                    invoke("offload", *flags, "--offline", fail=reason)
                receipt.write_text(json.dumps(dict(result, archiveId=verified["archiveId"])))
                invoke("offload", *flags, "--offline", fail="Incomplete or unexpected fields")
                self.assertEqual(inventory(project), baseline)
                receipt.write_text(json.dumps(verified))
                invoke("verify", *flags)
                invoke("offload", *flags, fail="stopped writers")
                os.utime(doc, (1, 1))
                invoke("offload", *flags, "--offline", fail="differs from verified archive")
                t = baseline[doc.relative_to(project)][3]
                os.utime(doc, ns=(t, t))
                self.assertEqual(inventory(project), baseline)
                if plain:
                    original_inode = project.stat().st_ino
                    held = json.loads(invoke("offload", *flags, "--offline", "--retain-original"))
                    original = Path(held["retainedOriginal"])
                    self.assertEqual(original.parent.parent, root)
                    self.assertEqual(original.parent.stat().st_mode & 0o777, 0o700)
                    self.assertEqual(original.stat().st_ino, original_inode)
                    self.assertEqual(inventory(original), baseline)
                    self.assertEqual(list(project.iterdir()), [state])
                    self.assertNotIn("retainedOriginal", json.loads(state.read_text())["offloaded"])
                    # Rehearse an immediate rollback without fetching another copy.
                    runpy.run_path(str(CLI))["exchange"](project, original)
                    self.assertEqual(project.stat().st_ino, original_inode)
                    self.assertEqual(inventory(project), baseline)
                    self.assertEqual(list(original.iterdir()), [original / "project.json"])
                    (original / "project.json").unlink()
                    original.rmdir()
                    original.parent.rmdir()
                invoke("offload", *flags, "--offline")
                self.assertEqual(list(project.iterdir()), [state])
                receipt.unlink()
                self.assertEqual(json.loads(run(sys.executable, "-B", str(CLI), "receipt",
                                                "--project", project)), verified)
                archive = archive.rename(root / "download")
                saved = archive.read_bytes()
                archive.write_bytes(saved[:-1])
                invoke("restore", "--offline", fail="Archive size or digest mismatch")
                archive.write_bytes(bytes([saved[0] ^ 1]) + saved[1:])
                invoke("restore", "--offline", fail="Archive size or digest mismatch")
                self.assertEqual(list(project.iterdir()), [state])
                archive.write_bytes(saved)
                unexpected = project / "new-work"
                unexpected.write_text("keep")
                invoke("restore", "--offline", fail="Unexpected local files")
                self.assertEqual(unexpected.read_text(), "keep")
                unexpected.unlink()
                invoke("restore", "--offline")
                self.assertEqual(inventory(project), baseline)
                if sys.platform == "darwin":
                    self.assertEqual("".join(run("xattr", "-px", spotlight, doc).split()).upper(),
                                     "0011AA00FF")
                run(*git, "fsck", "--full")
                run("git", "--git-dir", str(project / ".source-lifecycle/git"), "fsck", "--full")
                self.assertFalse(list(root.glob(".project-restore-*")))
            finally:
                if not plain:
                    run("gpgconf", "--kill", "gpg-agent")


if __name__ == "__main__":
    unittest.main()
