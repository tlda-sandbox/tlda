# Offloading a closed project

Ordinary Archive keeps the project on disk. An offloaded project keeps its
name and metadata in the same directory, with a private receipt in
`project.json`. A private archive holds the project files, Git stores and
rendered history. Authorized readers see that restoration is required.
Opening a link does not fetch an archive or start a build.

Use this procedure only for an **already archived, independent** project.
Confirm the canonical name, the owner's retirement decision and any replacement.
Exclude active bindings, published or referenced book members, pending builds,
open reviews, assignments, solutions, submission dependencies and active rooms.
Compare candidates with the project, path and source revision in each served
build's `referencedSources`. A published book can depend on an archived member
even when the site lists only the parent. Preserve explicit reuse links and
the project IDs and restore pointers at both ends.
Check the destination's authorization for the whole tree, including edit logs,
Git authorship and annotations. A public page alone cannot establish this.

## Before moving anything

1. Verify that the installed server recognizes offloaded projects. Older
   servers can mistake missing directories for a new build or empty history.
2. Arrange an offline window. Stop writers and prevent relaunches for both
   directory exchanges. The `--offline` flag is the operator's confirmation.
   It does not stop a process. Keep the existing server databases and backups.
3. Use a private working directory outside the project tree. Allow space for
   the archive, an independent download and one restored project.
   Use the original filesystem and account for restoration. The command
   requires Python 3.9+, Git and atomic directory exchange.
4. For encrypted archives, configure GnuPG locally and verify the recipient's
   full fingerprint, key custody and independent recovery copy. Keep keys and
   passphrases out of project files, receipts and storage credentials.

## Pack and verify

Set `PROJECT` to the absolute directory of the project and `WORK` to the
private work directory. Use fresh file names. The project must remain unchanged.
Choose exactly one protection mode. For GPG encryption use

```sh
umask 077
python3 -B bin/project-offload.py pack --project "$PROJECT" \
  --archive "$WORK/upload.gpg" --recipient "$RECIPIENT_FINGERPRINT" > "$WORK/pack.json"
```

For a non-sensitive project explicitly approved for owner-only Drive storage,
the following command writes an **unencrypted** gzip-compressed tar file.
Exclude credentials, student records, restricted material and sensitive or
unapproved collaborator data. Confirm that the folder and file are private to
the intended owner. The pack command works locally and cannot check Drive access.

```sh
umask 077
python3 -B bin/project-offload.py pack --project "$PROJECT" \
  --archive "$WORK/upload.tar.gz" --plain-private-drive > "$WORK/pack.json"
```

The manifest records the project name, both Git stores' heads and refs, paths,
types, owners, modes, modification times, link targets and file digests.
Unsupported metadata or external links require separate review. The operation
does not edit the source tree.

Use the approved private transport to check the destination identity and
permissions, upload the archive and download it independently to
`readback`. The returned `receipt.json` preserves the canonical `project`,
`format` (`tlda-project-v1.tar.gz.gpg` or `tlda-project-v1.tar.gz`),
`sha256`, `bytes` and `manifestSha256`
from the pack result. The transport adds its opaque `archiveId`, the native
`driveFileId` and the owner's `webViewLink` for that file. Keep the receipt and
destination account identity in protected operator records accessible without
the transport machine. Keep credentials and decryption keys separate.

The transport verifies Drive ownership and the file ID. The following command
checks the link against the ID, verifies the downloaded bytes and compares
the restored project with the original.

```sh
python3 -B bin/project-offload.py verify --project "$PROJECT" \
  --archive "$WORK/readback" --receipt "$WORK/receipt.json"
```

Rehearse the exchange and restore on an isolated copy. Verify that the app
can read the restored page, referenced assets and history. Only after those
checks and a final dependency check, exchange the verified project for its
metadata record in the offline window.

```sh
python3 -B bin/project-offload.py offload --offline --retain-original \
  --project "$PROJECT" --archive "$WORK/readback" \
  --receipt "$WORK/receipt.json" > "$WORK/exchange.json"
```

The command verifies the entire download again, swaps directories and
compares the displaced tree with the manifest. With `--retain-original`,
the result names that tree in `retainedOriginal`. It remains in a private
directory outside the project registry. Without the flag, a successful
exchange removes it immediately.

Restart the same marker-aware release. Verify health, the project list,
the restore-required response and access to a separate online project.
If verification fails, stop the writers again, verify the retained tree
against the download and the marker against the receipt, then atomically
exchange the two directories back. Keep both if either check fails.
Release the retained original only after the service checks pass and the
displaced tree still matches the verified archive. Record net free space
after staging files are cleared.

## Restore explicitly

Read the retained receipt into a private file for the transport.

```sh
umask 077
python3 -B bin/project-offload.py receipt --project "$PROJECT" > "$WORK/restore.json"
```

To retrieve without the original transport configuration, sign in as the
recorded owner and open `webViewLink` in Drive. Check the file ID against
`driveFileId`, confirm the file remains private and download the original
as `readback`. The link grants no access by itself. When using the
transport, require the object under `archiveId` to have the same native
Drive ID. Compare the byte count and SHA-256 with the receipt before stopping
writers. Use the original directory containing only the retained metadata.

```sh
python3 -B bin/project-offload.py restore --offline --project "$PROJECT" \
  --archive "$WORK/readback"
```

The retained record pins the expected object and manifest digests. The
command restores the original archived state, including the old pages. Opening
it for editing remains a separate action. Check the actual reader and history
before retiring any recovery material.

After an interruption keep the service offline. Inspect the canonical
directory and any adjacent `.project-restore-*` staging directory in the
parent of the projects directory. Preserve both until the manifest, receipt
and state of the exchange have been reconciled. Never use project deletion
to finish an interrupted exchange.
