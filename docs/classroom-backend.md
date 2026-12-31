# Classroom backend

The independent Classroom process serves identities, courses, received hand-ins,
retained private documents, annotation rooms, recordings and returned feedback.
It does not start fleet, a broker, machine-daemon transport, source editing,
source sync, project discovery or document builds. The writing server continues
using its existing entry and supplies source/build dependencies to its own
Classroom adapter.

Configure these deployment-owned values before selecting the Classroom server
entry in the normal runtime declaration:

| Variable | Meaning |
| --- | --- |
| `TLDA_CLASSROOM_DB` | Absolute filename of the existing Classroom SQLite database. |
| `TLDA_CLASSROOM_FILES_DIR` | Absolute existing document-file root, containing received archives and legacy output/recordings directories. |
| `TLDA_CLASSROOM_ROOMS_DIR` | Absolute existing room root, containing sync snapshots and compressed changelogs. It may equal the document-file root. |
| `TLDA_CLASSROOM_CLIENT_LOG` | Absolute filename for fault and log reports from the Classroom front end and published pages, received at `POST /api/log`. It rotates by size. |
| `PORT` | Explicit listening port, from 1 through 65535. |
| `HOST` | Listening interface; defaults to loopback. |
| `TLDA_CLASSROOM_READER_URLS` | JSON array of existing approved HTTPS reader bases ending in `/`. Defaults to `[]`, disabling cross-origin reader sessions. |
| `TLDA_CLASSROOM_PASSKEY_DEPLOYMENT` | A permanent name for this deployment's passkeys: 1 to 64 lowercase letters, digits or hyphens (`classroomPasskeyDeployment` in `server.yaml`). Passkeys belong to the reader's host, so a test and a real site on one host need different names. Without them, signing up on one replaces that person's passkey for the same course ID on the other. Set it before sign-up opens and never change it. |
| `TLDA_CLASSROOM_PASSKEY_DOMAIN` | The domain one passkey works across, when the class site and this server are both under it: `class.example` for a site at `class.example` and a server at `api.class.example` (`classroomPasskeyDomain` in `server.yaml`). Sites elsewhere keep passkeys of their own. Set it before sign-up opens and never change it. |

The entry is `server/classroom-server.mjs`, run with the existing Node `tsx`
loader. It reads the normal deployed build stamp and exposes `/api/build-info`
and `/api/health`, identifying the service as `classroom`. Deploy and supervise
it through the environment's declared runtime, from canonical main. Do not
start an additional server from a feature worktree.

For the existing managed macOS preview role, set `serverEntry: classroom` in
its deployment-owned preview `server.yaml`, using the normal configuration
apply. The default (absent, or `unified`) keeps its current writing-server entry.
Only the preview role supports this switch; testing and every other loop stay
unchanged. The preview loop forwards its existing approved reader bases and
uses its existing Classroom database and document/room directories. Its normal
supervisor, guarded deployment verification and rollback remain in use. There
is no second listener or second room writer.

Operator admission uses the existing environment secrets
`TLDA_TOKEN_READ`, `TLDA_TOKEN_RW` or `TLDA_TOKEN_AGENT`; at least one is required.
They do not confer Classroom membership. Existing student, instructor, device
and browser-session credentials resolve through the same database tables and
use the same cookies, headers and origin rules. No credential is created by
selecting this backend.

New hand-ins use the existing Classroom upload/download endpoints and durable
received-ZIP storage. They need no registered project or assignment, and no
server-side build. Current private pages remain under `/docs`; the compact
document-metadata and recording endpoints retain `/api/projects` addresses so
existing readers can use them. This mount contains no project list, source
editing, source history rendering or project lifecycle operations.

Legacy compatibility reads the existing `project.json`, `output`, recorded
build-status journal, sync snapshots, compressed changelogs and recordings in
place. It does not create a source lifecycle, rebuild missing output, or move
or delete old work. An unreadable legacy artifact is a read failure. It is not
reported as an empty successful export. Room identifiers, schema validators,
recording references and byte-range audio responses are shared with the writing
server.

The independent process provides no frontend shell. A frontend must point its
Classroom API, private document and sync transports at the declared backend.
Selecting the backend alone does not complete the separate Classroom frontend
or the final deployment cutover. Verify the actual process entry, served
revision, health, real hand-in and retained returned feedback on that deployment
before reporting it delivered.

## Notebook rooms

A published paper keeps personal marks in the reader’s browser. Build the
reader with `VITE_BASE_PATH=./ pnpm exec vite build` so dynamically loaded
files resolve inside each paper. To add a shared room, stage the paper with
`bin/stage-paper-snapshot.mjs --feedback-origin
https://rooms.example.org` alongside the usual snapshot arguments. Run a
dedicated Classroom process with its own `TLDA_CLASSROOM_DB` and
`TLDA_CLASSROOM_FILES_DIR`, both outside the published directory. Serve the
reader over HTTPS on one origin throughout the notebook. Forward WebSocket
upgrades under `/sync/` and requests under `/api/projects/` to the room server.
Configure `TLDA_CLASSROOM_READER_URLS` with the trusted reader bases and
`TLDA_CLASSROOM_PAPERS` with a nonempty JSON array of entries such as
`{"manifestPath":"/srv/papers/article/manifest.json","ownerId":"unassigned"}`.

The reader signs up once with a passkey. To set up ownership, verify the
owner’s full account ID from their account menu, set that ID as `ownerId` for
each paper they own, and restart the notebook process. The first signup has
no special privileges. Display names are self-selected and can repeat.

The owner can open the account menu on a paper to grant or revoke write
access. Match the account ID as well as the name. Changing access reconnects
the affected user’s open room sessions. Each publication has a distinct room
identified by project, ordered roots and full revision. Publishing a new
revision creates a new room.

Anyone who can read the publication can see shared ink and play its AV
stickies. Choose **Room** in the layers control to draw there. **Mine** keeps
notes in the current browser. The room does not expose previous private
messages, their recordings, course work or fleet mail.
