import Database from 'better-sqlite3'
import crypto from 'crypto'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { solutionsOpenAt } from './classroom-solution-opening.mjs'

const DEFAULT_DB = process.env.TLDA_CLASSROOM_DB
  || (process.env.TLDA_FLEET_DB ? path.join(path.dirname(process.env.TLDA_FLEET_DB), 'classroom.db') : null)
  || path.join(os.homedir(), '.config', 'tlda', 'classroom.db')
const STATUSES = new Set(['ungraded', 'graded', 'returned'])
const STUDENT_LAYER_SCOPES = new Set(['student', 'common'])

export function hashEnrollmentToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex')
}

// An instructor's passkeys are for one class; a student's are the person's, whichever class they were made in.
const PASSKEYS_OF_ONE = `principal_type=@principalType AND (
  (principal_id=@principalId AND course_id=@courseId)
  OR (principal_type='student' AND principal_id IN (SELECT id FROM students WHERE COALESCE(person_id,id)=(SELECT COALESCE(person_id,id) FROM students WHERE id=@principalId))))`

/** Handed in after the homework was due. A homework with no recorded deadline has nothing to be late for. */
const isLate = (assignment, submittedAt) => Boolean(assignment.dueAt) && Date.parse(submittedAt) > Date.parse(assignment.dueAt)

export class ClassroomStore {
  constructor(dbPath = DEFAULT_DB) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = FULL')
    this.#migrate()
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS courses (
        id TEXT PRIMARY KEY, title TEXT NOT NULL,
        preferred_name TEXT, pronouns TEXT
      );
      CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL, enrollment_token_hash TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 1
      );
      -- Instructors are identity rows with per-person tokens, mirroring
      -- students: a token resolves to a person, and membership in a course's
      -- instructors group is the relation that grants instructor access. The
      -- shared RW bearer never resolves to an instructor (see classroomPrincipal
      -- in routes/classroom.mjs). Additive only: no existing table is altered.
      CREATE TABLE IF NOT EXISTS instructors (
        id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL, preferred_name TEXT, pronouns TEXT,
        token_hash TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS student_device_credentials (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        transfer_code_hash TEXT UNIQUE NOT NULL,
        device_token_hash TEXT UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT
      );
      -- The instructor's one-time browser handoff, mirroring the student
      -- device transfer above: a short-lived single-use code minted by an
      -- instructor identity, consumed at first redemption or expiry. It names
      -- an INSTRUCTOR row, which the student table's foreign key cannot, so it
      -- is a separate table rather than a generalized column — the student
      -- transfer's shape, gating, and behaviour are unchanged. Only the code's
      -- hash is persisted. Redeeming mints a separate browser-session
      -- credential (see instructor_browser_sessions below): the long-lived
      -- per-person token the setup CLI holds keeps resolving, and the fresh
      -- session value rides back only as the HttpOnly cookie, so many browsers
      -- may each hold their own session beside the CLI.
      CREATE TABLE IF NOT EXISTS instructor_browser_handoffs (
        id TEXT PRIMARY KEY,
        instructor_id TEXT NOT NULL REFERENCES instructors(id) ON DELETE CASCADE,
        transfer_code_hash TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT
      );
      -- One row per redeemed browser: the session token's hash bound to the
      -- instructor it was minted for. Hash-only at rest, like every other
      -- classroom credential — the raw value exists only in the browser's
      -- HttpOnly cookie, never in a URL, body, or log. Survives beside the
      -- instructor's long-lived token (which keeps resolving) and beside every
      -- earlier session, so a second browser login disturbs nobody.
      CREATE TABLE IF NOT EXISTS instructor_browser_sessions (
        id TEXT PRIMARY KEY,
        instructor_id TEXT NOT NULL REFERENCES instructors(id) ON DELETE CASCADE,
        session_token_hash TEXT UNIQUE NOT NULL,
        handoff_id TEXT REFERENCES instructor_browser_handoffs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        title TEXT NOT NULL, due_at TEXT NOT NULL, solutions_doc_key TEXT,
        solutions_version TEXT, template_doc_key TEXT, template_version TEXT,
        source_doc_key TEXT, handout_filter TEXT, solution_filter TEXT,
        book_page_file TEXT
      );
      CREATE TABLE IF NOT EXISTS submissions (
        assignment_id TEXT NOT NULL,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        content_ref TEXT NOT NULL, submitted_at TEXT NOT NULL,
        grading_status TEXT NOT NULL DEFAULT 'ungraded' CHECK (grading_status IN ('ungraded','graded','returned')),
        graded_at TEXT, returned_at TEXT,
        PRIMARY KEY (assignment_id, student_id)
      );
      CREATE TABLE IF NOT EXISTS feedback_marks (
        id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, student_id TEXT NOT NULL,
        title TEXT NOT NULL, text TEXT NOT NULL, attached INTEGER NOT NULL DEFAULT 1,
        visibility TEXT NOT NULL DEFAULT 'instructor-draft' CHECK (visibility IN ('instructor-draft','returned')),
        created_at TEXT NOT NULL, returned_at TEXT,
        FOREIGN KEY (assignment_id, student_id) REFERENCES submissions(assignment_id, student_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS classroom_draft_library (
        assignment_id TEXT NOT NULL,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL,
        id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('photo','plot','pdf','table')),
        seq INTEGER NOT NULL,
        path TEXT,
        mime_type TEXT,
        name TEXT,
        data TEXT NOT NULL,
        meta_json TEXT,
        removed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (assignment_id, student_id, question_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_classroom_draft_library_path
        ON classroom_draft_library(assignment_id, student_id, path) WHERE path IS NOT NULL;
      CREATE TABLE IF NOT EXISTS classroom_passkeys (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        principal_type TEXT NOT NULL CHECK (principal_type IN ('student','instructor')),
        principal_id TEXT NOT NULL,
        user_handle TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        rp_id TEXT NOT NULL,
        public_key_jwk TEXT NOT NULL,
        alg INTEGER NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        transports_json TEXT,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE(course_id, rp_id, credential_id)
      );
      CREATE INDEX IF NOT EXISTS idx_classroom_passkeys_principal
        ON classroom_passkeys(course_id, principal_type, principal_id) WHERE revoked_at IS NULL;
      CREATE TABLE IF NOT EXISTS classroom_webauthn_challenges (
        id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('register','authenticate')),
        challenge TEXT UNIQUE NOT NULL,
        principal_type TEXT,
        principal_id TEXT,
        expected_origin TEXT NOT NULL,
        expected_rp_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_classroom_webauthn_challenges_expires
        ON classroom_webauthn_challenges(expires_at);
      CREATE TABLE IF NOT EXISTS missing_solution_alerts (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
        due_at TEXT NOT NULL,
        alerted_at TEXT NOT NULL
      );
    `)
    if (this.db.pragma('table_info(classroom_passkeys)').some(column => column.name === 'last_used_at')) {
      // Older servers still select this column if a deployment is rolled back.
      this.db.exec('UPDATE classroom_passkeys SET last_used_at=NULL WHERE last_used_at IS NOT NULL')
    }
    const courseColumns = new Set(this.db.pragma('table_info(courses)').map(column => column.name))
    if (!courseColumns.has('preferred_name')) this.db.exec('ALTER TABLE courses ADD COLUMN preferred_name TEXT')
    if (!courseColumns.has('pronouns')) this.db.exec('ALTER TABLE courses ADD COLUMN pronouns TEXT')
    this.#requireCoursePreferredName()
    const assignmentColumns = new Set(this.db.pragma('table_info(assignments)').map(column => column.name))
    if (!assignmentColumns.has('template_doc_key')) this.db.exec('ALTER TABLE assignments ADD COLUMN template_doc_key TEXT')
    if (!assignmentColumns.has('source_doc_key')) this.db.exec('ALTER TABLE assignments ADD COLUMN source_doc_key TEXT')
    if (!assignmentColumns.has('handout_filter')) this.db.exec('ALTER TABLE assignments ADD COLUMN handout_filter TEXT')
    if (!assignmentColumns.has('solution_filter')) this.db.exec('ALTER TABLE assignments ADD COLUMN solution_filter TEXT')
    if (!assignmentColumns.has('book_page_file')) this.db.exec('ALTER TABLE assignments ADD COLUMN book_page_file TEXT')
    // The project a student is sent to. Recorded rather than derived: setup takes
    // --handout, --source and --project-prefix as independent documented flags, so
    // `<prefix>-handout` is a default and not a structural fact — `--handout Y`
    // makes the name unrecoverable from anything else the row holds. Deriving it
    // would silently address a project that need not exist. Its three siblings
    // (source, solutions, template) are stored for the same reason.
    if (!assignmentColumns.has('handout_doc_key')) this.db.exec('ALTER TABLE assignments ADD COLUMN handout_doc_key TEXT')
    // Which file in the frozen project is the template. classroomTemplateSource
    // could only ever read the project's mainFile, and the handout project's is
    // the rendered HTML -- so the only QMD it could reach was the master, which
    // carries no answer blocks at all. Naming the file is what lets the template
    // be the generated handout QMD, which is already committed in that project.
    if (!assignmentColumns.has('template_file')) this.db.exec('ALTER TABLE assignments ADD COLUMN template_file TEXT')
    // The generator reads the master, while template_file names its generated
    // student QMD. Freeze both paths so later mainFile edits cannot select a
    // different master from the same immutable build tree.
    if (!assignmentColumns.has('template_source_file')) this.db.exec('ALTER TABLE assignments ADD COLUMN template_source_file TEXT')
    for (const column of ['template_source_environment', 'template_archive_file', 'template_sha256', 'template_build_tree']) {
      if (!assignmentColumns.has(column)) this.db.exec(`ALTER TABLE assignments ADD COLUMN ${column} TEXT`)
    }
    // The answer ids a submission actually contains. Problem-by-problem marking
    // pairs one exercise across every student, so the join key has to survive
    // upload rather than being re-derived by reparsing each archive.
    const submissionColumns = new Set(this.db.pragma('table_info(submissions)').map(column => column.name))
    if (!submissionColumns.has('answer_ids')) this.db.exec('ALTER TABLE submissions ADD COLUMN answer_ids TEXT')
    // WHERE THIS SUBMISSION'S RENDERED PAGE IS, carried by the submission itself.
    //
    // A submission is a student's rendered work plus who and when. The marking
    // surface needs all three, and it had two: it took `contentRef` and asked
    // `/api/projects/<contentRef>` for `pageFiles[0]` -- a field only
    // `finalizeDocumentBuild` writes, only at the end of a successful build. So
    // showing an instructor one student's answer required a build to have run,
    // which required a box that builds, which `pic` is not: it is the sync and
    // serving box. Every submission that renders there was built on or before
    // 2026-10-02 and nothing has built since.
    //
    // The page path is a property of the submission, not a derivable fact about
    // a build. Stored here, rendering can happen anywhere -- the Mini, a
    // laptop, by hand -- and the surface that serves it stops caring whether a
    // build system was ever involved. Null means "ask the project", which is
    // exactly today's behaviour, so nothing that works now changes.
    if (!submissionColumns.has('page_path')) this.db.exec('ALTER TABLE submissions ADD COLUMN page_path TEXT')
    if (!submissionColumns.has('title')) this.db.exec('ALTER TABLE submissions ADD COLUMN title TEXT')
    if (!submissionColumns.has('archive_file')) this.db.exec('ALTER TABLE submissions ADD COLUMN archive_file TEXT')
    this.#removeAssignmentRegistrationRequirement()
    // Every hand-in, one row each, written once and never changed: the receipt.
    // `submissions` holds the one being marked and is replaced by the next.
    this.db.exec(`CREATE TABLE IF NOT EXISTS hand_ins (
        archive_file TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        content_ref TEXT NOT NULL, submitted_at TEXT NOT NULL,
        page_path TEXT, title TEXT, sha256 TEXT, build_failed INTEGER NOT NULL DEFAULT 0,
        -- Taken although something about it was odd: what, in words, until an
        -- instructor says where it belongs. 'sorted_into' is the row that made.
        problem TEXT, sorted_at TEXT, sorted_into TEXT,
        -- When the student pressed Submit, by their own computer's clock, if that was earlier.
        pressed_at TEXT
      );
      -- Which press of the button made each one, or found it here already: a
      -- press sent again after a lost answer gets the same answer. 'began_at' is
      -- when it first began to arrive, which decides which work is the newest.
      CREATE TABLE IF NOT EXISTS hand_in_presses (
        press TEXT NOT NULL, student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        archive_file TEXT NOT NULL, began_at TEXT NOT NULL, PRIMARY KEY (student_id, press)
      );
      CREATE INDEX IF NOT EXISTS idx_hand_ins_student ON hand_ins(assignment_id, student_id, submitted_at);
      INSERT OR IGNORE INTO hand_ins(archive_file,assignment_id,student_id,content_ref,submitted_at,page_path,title)
        SELECT archive_file,assignment_id,student_id,content_ref,submitted_at,page_path,title FROM submissions WHERE archive_file IS NOT NULL`)
    // Nothing here ever deletes a hand-in, so the database refuses to: not for a
    // script or a person at a prompt either, and not by way of a student or a
    // class. The table rebuild above drops whole tables, which this does not see.
    for (const table of ['submissions', 'hand_ins']) {
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS keep_${table} BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'A hand-in is never deleted. Nothing was changed.'); END`)
    }
    const deviceColumns = new Set(this.db.pragma('table_info(student_device_credentials)').map(column => column.name))
    if (!deviceColumns.has('challenge')) this.db.exec('ALTER TABLE student_device_credentials ADD COLUMN challenge TEXT')
    const studentColumns = new Set(this.db.pragma('table_info(students)').map(column => column.name))
    if (!studentColumns.has('preferred_name')) this.db.exec('ALTER TABLE students ADD COLUMN preferred_name TEXT')
    if (!studentColumns.has('pronouns')) this.db.exec('ALTER TABLE students ADD COLUMN pronouns TEXT')
    // One person can be a student in several classes: the same value on each
    // of their rows, and one passkey for all of them.
    // Somebody made up to try a homework before a class gets it: never listed, counted or exported.
    if (!studentColumns.has('made_up')) this.db.exec('ALTER TABLE students ADD COLUMN made_up INTEGER NOT NULL DEFAULT 0')
    if (!studentColumns.has('person_id')) this.db.exec('ALTER TABLE students ADD COLUMN person_id TEXT')
    if (!this.db.pragma('table_info(courses)').some(column => column.name === 'closed')) this.db.exec('ALTER TABLE courses ADD COLUMN closed INTEGER NOT NULL DEFAULT 0')
    this.db.exec(`CREATE TABLE IF NOT EXISTS class_list (
      course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
      email TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (course_id, email)
    )`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS class_schedule (
      course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
      id TEXT NOT NULL, title TEXT NOT NULL, out_at TEXT NOT NULL, due_at TEXT NOT NULL, PRIMARY KEY (course_id, id)
    )`)
    // Student IDs include the university login. Give shared names a separate
    // address which can safely be passed to another member of the class.
    if (!studentColumns.has('profile_id')) this.db.exec('ALTER TABLE students ADD COLUMN profile_id TEXT')
    if (!studentColumns.has('picture')) this.db.exec('ALTER TABLE students ADD COLUMN picture TEXT')
    if (!studentColumns.has('share_profile')) this.db.exec('ALTER TABLE students ADD COLUMN share_profile INTEGER NOT NULL DEFAULT 0')
    this.db.exec(`
      UPDATE students SET profile_id=lower(hex(randomblob(16))) WHERE profile_id IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_students_profile ON students(profile_id);
    `)
    if (!studentColumns.has('university_login')) this.db.exec('ALTER TABLE students ADD COLUMN university_login TEXT')
    if (!studentColumns.has('layer_scope')) this.db.exec("ALTER TABLE students ADD COLUMN layer_scope TEXT NOT NULL DEFAULT 'student' CHECK (layer_scope IN ('student','common'))")
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_students_course_login ON students(course_id, university_login) WHERE university_login IS NOT NULL')
    const draftLibraryColumns = new Set(this.db.pragma('table_info(classroom_draft_library)').map(column => column.name))
    if (!draftLibraryColumns.has('meta_json')) this.db.exec('ALTER TABLE classroom_draft_library ADD COLUMN meta_json TEXT')
  }

  /**
   * Finish the migration that added `preferred_name`.
   *
   * `c6801c53e` added it with a bare `ALTER TABLE courses ADD COLUMN
   * preferred_name TEXT` — nullable, no backfill — on a field the app treats as
   * required, and then had `/me` answer 409 when it was missing. Every course
   * predating that commit was null forever, which is every real course on the
   * teaching box, and the 409 stopped the solution chapter's marking from
   * installing at all. The visible symptom was a toast about a name.
   *
   * Its sibling two lines down is how it should have been written the first
   * time: `layer_scope` went in as `NOT NULL DEFAULT 'student'`, so no row was
   * ever missing it. That is not available to a column that already exists, so
   * this backfills and rebuilds instead — the same end state, reached late.
   *
   * `Instructor` rather than the course title: the title is the name of a
   * course, and this field is displayed as the name of a person. A badge
   * reading "Logged in as Prediction, Inference, and Causality" would be a
   * worse answer than a generic one.
   *
   * Idempotent, and skipped entirely once the column is already NOT NULL, so
   * opening the database does not rewrite the table every time.
   *
   * FOREIGN KEYS GO OFF AROUND THE REBUILD, AND THAT IS NOT OPTIONAL.
   * `students` and `assignments` reference `courses(id)` ON DELETE CASCADE, and
   * the constructor turns foreign keys on. Dropping the old table with them
   * enforced deletes every student and every assignment of every course —
   * silently, as a cascade, in the migration that runs on open. This is
   * SQLite's documented rebuild procedure for exactly that reason. The pragma
   * is a no-op inside a transaction, so it is set outside one, and
   * `foreign_key_check` runs before the commit rather than trusting that.
   */
  #requireCoursePreferredName() {
    const column = this.db.pragma('table_info(courses)').find(candidate => candidate.name === 'preferred_name')
    if (!column || column.notnull) return
    this.db.pragma('foreign_keys = OFF')
    try {
      this.db.exec(`
        BEGIN;
        UPDATE courses SET preferred_name = 'Instructor'
          WHERE preferred_name IS NULL OR trim(preferred_name) = '';
        CREATE TABLE courses_rebuilt (
          id TEXT PRIMARY KEY, title TEXT NOT NULL,
          preferred_name TEXT NOT NULL, pronouns TEXT
        );
        INSERT INTO courses_rebuilt(id, title, preferred_name, pronouns)
          SELECT id, title, preferred_name, pronouns FROM courses;
        DROP TABLE courses;
        ALTER TABLE courses_rebuilt RENAME TO courses;
      `)
      const violations = this.db.pragma('foreign_key_check')
      if (violations.length > 0) {
        this.db.exec('ROLLBACK')
        throw new Error(`classroom store: rebuilding courses for a NOT NULL preferred_name left ${violations.length} foreign key violation(s); the database is unchanged. First: ${JSON.stringify(violations[0])}`)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.db.pragma('foreign_keys = ON')
    }
  }

  close() { this.db.close() }

  // Rebuild rather than disabling foreign keys for normal writes. Feedback's
  // composite reference and every existing submission value survive unchanged.
  #removeAssignmentRegistrationRequirement() {
    if (!this.db.pragma('foreign_key_list(submissions)').some(key => key.table === 'assignments')) return
    this.db.pragma('foreign_keys = OFF')
    try {
      this.db.transaction(() => {
        this.db.exec(`CREATE TABLE submissions_rebuilt (
          assignment_id TEXT NOT NULL,
          student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
          content_ref TEXT NOT NULL, submitted_at TEXT NOT NULL,
          grading_status TEXT NOT NULL DEFAULT 'ungraded' CHECK (grading_status IN ('ungraded','graded','returned')),
          graded_at TEXT, returned_at TEXT, answer_ids TEXT, page_path TEXT, title TEXT, archive_file TEXT,
          PRIMARY KEY (assignment_id, student_id)
        );
        INSERT INTO submissions_rebuilt SELECT assignment_id, student_id, content_ref, submitted_at,
          grading_status, graded_at, returned_at, answer_ids, page_path, title, archive_file FROM submissions;
        DROP TABLE submissions;
        ALTER TABLE submissions_rebuilt RENAME TO submissions;`)
        const violations = this.db.pragma('foreign_key_check')
        if (violations.length) throw new Error(`classroom store: submission migration refused; foreign key violation: ${JSON.stringify(violations[0])}`)
      })()
    } finally {
      this.db.pragma('foreign_keys = ON')
    }
  }

  upsertCourse({ id, title, preferredName, pronouns }) {
    const existing = this.getCourse(id)
    // A NEW COURSE MUST BE NAMED. AN EXISTING ONE KEEPS THE NAME IT HAS.
    //
    // Nothing forced the issue when the column went in nullable, which is how
    // four courses sat unnamed for three weeks while the solution chapter's
    // marking silently never installed. The schema refuses a null now, and this
    // refuses the call that would have wanted one — so an omission fails at the
    // caller that made it rather than as a missing feature weeks later.
    //
    // An update that names nobody carries no opinion about the name and leaves
    // the stored one alone. That is what lets a caller change a course's title
    // without having to know its instructor.
    const named = String(preferredName ?? '').trim()
    if (!existing && !named) {
      throw new Error(`classroom store: course "${id}" cannot be created without an instructor's preferred name — it is shown as the name of a person, and nothing else on the row can stand in for it.`)
    }
    const nextPreferredName = named || existing.preferred_name
    const nextPronouns = pronouns === undefined ? (existing?.pronouns || null) : (String(pronouns ?? '').trim() || null)
    this.db.prepare(`INSERT INTO courses(id,title,preferred_name,pronouns) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, preferred_name=excluded.preferred_name, pronouns=excluded.pronouns`)
      .run(id, title, nextPreferredName, nextPronouns)
    return this.getCourse(id)
  }

  getCourse(id) { return this.db.prepare('SELECT * FROM courses WHERE id=?').get(id) || null }

  /**
   * Whether there is a class on this box at all.
   *
   * The question "is there anything here to withhold", asked of the thing that
   * would know. Every server constructs a ClassroomStore whether or not anyone
   * ever put a course in it, so the store existing says nothing; a course in it
   * says everything.
   */
  hasAnyCourse() { return Boolean(this.db.prepare('SELECT 1 FROM courses LIMIT 1').get()) }

  upsertStudent({ id, courseId, displayName, preferredName, pronouns, enrollmentToken, active = true, layerScope = 'student' }) {
    if (!STUDENT_LAYER_SCOPES.has(layerScope)) throw new Error(`invalid student layer scope: ${layerScope}`)
    const nextPreferredName = String(preferredName ?? displayName ?? '').trim()
    if (!nextPreferredName) throw new Error('preferred name is required')
    const tokenHash = hashEnrollmentToken(enrollmentToken)
    // An enrollment belongs to one course. Constrain the write itself and
    // read back the student only when the insert or update actually happened.
    const { changes } = this.db.prepare(`INSERT INTO students(id,course_id,display_name,preferred_name,pronouns,enrollment_token_hash,active,layer_scope,profile_id) VALUES (?,?,?,?,?,?,?,?,lower(hex(randomblob(16))))
      ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, preferred_name=excluded.preferred_name,
      pronouns=CASE WHEN ? THEN students.pronouns ELSE excluded.pronouns END,
      enrollment_token_hash=excluded.enrollment_token_hash, active=excluded.active, layer_scope=excluded.layer_scope
      WHERE students.course_id=excluded.course_id`)
      .run(id, courseId, nextPreferredName, nextPreferredName, String(pronouns ?? '').trim() || null,
        tokenHash, active ? 1 : 0, layerScope, Number(pronouns === undefined))
    if (!changes) throw Object.assign(new Error('Student ID unavailable'), { code: 'STUDENT_ID_UNAVAILABLE' })
    return this.getStudent(id)
  }

  registerStudent({ courseId, preferredName, pronouns = null, universityLogin, enrollmentToken, personId = crypto.randomUUID(), madeUp = false }) {
    const id = `${courseId}:${universityLogin}`
    const tokenHash = hashEnrollmentToken(enrollmentToken)
    this.db.prepare(`INSERT INTO students(id,course_id,display_name,preferred_name,pronouns,enrollment_token_hash,active,university_login,person_id,made_up,profile_id)
      VALUES (?,?,?,?,?,?,1,?,?,?,lower(hex(randomblob(16))))`).run(id, courseId, preferredName, preferredName, pronouns || null, tokenHash, universityLogin, personId, madeUp ? 1 : 0)
    return this.getStudent(id)
  }

  /** The classes somebody can join now, for a page anybody may read: names only. */
  openCourses() { return this.db.prepare('SELECT id, title FROM courses WHERE closed=0 ORDER BY title').all() }

  /** Who a student is across classes: their person, email and names. */
  personOf(studentId) {
    return this.db.prepare(`SELECT COALESCE(person_id,id) AS personId, university_login AS universityLogin, COALESCE(preferred_name,display_name) AS preferredName, pronouns
      FROM students WHERE id=?`).get(studentId) || null
  }
  studentOfPerson(personId, courseId) {
    const row = this.db.prepare('SELECT id FROM students WHERE COALESCE(person_id,id)=? AND course_id=? AND active=1').get(personId, courseId)
    return row ? this.getStudent(row.id) : null
  }

  /** Replace a class's list. People already in the class are not touched: the list only says who was expected. */
  setClassList(courseId, people) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM class_list WHERE course_id=?').run(courseId)
      const add = this.db.prepare('INSERT OR REPLACE INTO class_list(course_id,email,name) VALUES (?,?,?)')
      for (const { email, name } of people) add.run(courseId, email, name)
    })()
    return this.classList(courseId)
  }
  /**
   * Replace the homeworks a class's schedule promises. It gives none of them a
   * place here: it is what the places are checked against.
   */
  setSchedule(courseId, homeworks) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM class_schedule WHERE course_id=?').run(courseId)
      const add = this.db.prepare('INSERT INTO class_schedule(course_id,id,title,out_at,due_at) VALUES (?,?,?,?,?)')
      for (const { id, title, outAt, dueAt } of homeworks) add.run(courseId, id, title, new Date(outAt).toISOString(), new Date(dueAt).toISOString())
    })()
    return this.withoutPlace(courseId)
  }
  /** Homeworks that are out, or go out within a week, and that this class has no place for. */
  withoutPlace(courseId, now = Date.now()) {
    return this.db.prepare(`SELECT id, title, out_at AS outAt, due_at AS dueAt FROM class_schedule s WHERE course_id=? AND out_at<=?
      AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.id=s.id AND a.course_id=s.course_id) ORDER BY out_at`)
      .all(courseId, new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString())
  }

  classList(courseId) { return this.db.prepare('SELECT email, name FROM class_list WHERE course_id=? ORDER BY name').all(courseId) }

  /**
   * End a class's student sign-ins, keeping every student, hand-in and mark:
   * their browsers, editors, links and passkeys stop working, and nobody new
   * can join. Instructors keep theirs.
   */
  endStudentSignIns(courseId, now = new Date().toISOString()) {
    return this.db.transaction(() => {
      const students = this.db.prepare('SELECT id FROM students WHERE course_id=?').all(courseId)
      const lock = this.db.prepare('UPDATE students SET enrollment_token_hash=? WHERE id=?')
      for (const { id } of students) lock.run(hashEnrollmentToken(crypto.randomBytes(32).toString('hex')), id)
      const devices = this.db.prepare('DELETE FROM student_device_credentials WHERE student_id IN (SELECT id FROM students WHERE course_id=?)').run(courseId).changes
      const passkeys = this.db.prepare(`UPDATE classroom_passkeys SET revoked_at=? WHERE principal_type='student' AND revoked_at IS NULL
        AND principal_id IN (SELECT id FROM students WHERE course_id=?)`).run(now, courseId).changes
      this.db.prepare('UPDATE courses SET closed=1 WHERE id=?').run(courseId)
      const kept = this.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE student_id IN (SELECT id FROM students WHERE course_id=?)').get(courseId).n
      return { students: students.length, devices, passkeys, submissionsKept: kept }
    })()
  }

  getStudent(id) { return this.db.prepare('SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns, active, layer_scope AS layerScope FROM students WHERE id=?').get(id) || null }
  studentForToken(token) {
    if (!token) return null
    const tokenHash = hashEnrollmentToken(token)
    const primary = this.db.prepare(`SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns, layer_scope AS layerScope FROM students
      WHERE enrollment_token_hash=? AND active=1`).get(tokenHash)
    if (primary) return primary
    return this.db.prepare(`SELECT st.id, st.course_id AS courseId, COALESCE(st.preferred_name,st.display_name) AS displayName, st.preferred_name AS preferredName, st.pronouns, st.layer_scope AS layerScope
      FROM student_device_credentials dc JOIN students st ON st.id=dc.student_id
      WHERE dc.device_token_hash=? AND dc.redeemed_at IS NOT NULL AND st.active=1`).get(tokenHash) || null
  }
  listStudents(courseId) { return this.db.prepare('SELECT id, course_id AS courseId, display_name AS displayName, university_login AS universityLogin, layer_scope AS layerScope FROM students WHERE course_id=? AND active=1 AND made_up=0 ORDER BY display_name').all(courseId) }

  /**
   * A redeemed browser's own credential, bound to its instructor.
   *
   * Separate row, separate secret: the long-lived per-person token is never
   * touched, so the setup CLI and every earlier browser keep resolving. The
   * store holds only the session hash; the raw value exists solely in the
   * HttpOnly cookie the redeem sets. Used only inside the atomic
   * redeemInstructorBrowserHandoff transaction below — never on its own, so a
   * recorded session always names the handoff that created it.
   */
  createInstructorBrowserSession({ id = crypto.randomUUID(), instructorId, handoffId = null, sessionToken, createdAt = new Date().toISOString() }) {
    const instructor = this.getInstructor(instructorId)
    if (!instructor || instructor.active === 0) throw new Error('instructor not found')
    this.db.prepare(`INSERT INTO instructor_browser_sessions(id,instructor_id,session_token_hash,handoff_id,created_at)
      VALUES (?,?,?,?,?)`).run(id, instructorId, hashEnrollmentToken(sessionToken), handoffId, createdAt)
    return this.getInstructor(instructorId)
  }

  /**
   * Register one instructor for a course, minting their per-person token.
   *
   * Mirrors `registerStudent` deliberately: id `<course>:<login>`, token
   * hashed at rest and returned once to the caller. The caller that mints the
   * FIRST instructor for a course is the setup CLI over the RW bearer — the
   * bootstrap path, and the only place the bearer authorises anything
   * classroom. Every instructor after that is minted by an instructor identity.
   */
  registerInstructor({ courseId, displayName, preferredName = null, pronouns = null, universityLogin, token }) {
    const id = `${courseId}:${universityLogin}`
    const tokenHash = hashEnrollmentToken(token)
    this.db.prepare(`INSERT INTO instructors(id,course_id,display_name,preferred_name,pronouns,token_hash,active)
      VALUES (?,?,?,?,?,?,1)`).run(id, courseId, displayName, preferredName || displayName, pronouns || null, tokenHash)
    return this.getInstructor(id)
  }

  /**
   * Replace an instructor's per-person token: the named one-time recovery for
   * a lost token. Browser sessions are rows of their own and survive this;
   * anything still presenting the old token stops resolving.
   */
  rotateInstructorToken({ instructorId, token }) {
    if (!token) throw new Error('instructor token is required')
    const result = this.db.prepare('UPDATE instructors SET token_hash=? WHERE id=? AND active=1').run(hashEnrollmentToken(token), instructorId)
    if (!result.changes) throw new Error('instructor not found in course')
    return this.getInstructor(instructorId)
  }

  getInstructor(id) { return this.db.prepare('SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns, active FROM instructors WHERE id=?').get(id) || null }

  instructorForToken(token) {
    if (!token) return null
    const tokenHash = hashEnrollmentToken(token)
    const primary = this.db.prepare(`SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns
      FROM instructors WHERE token_hash=? AND active=1`).get(tokenHash)
    if (primary) return primary
    // A redeemed browser's session, bound to its instructor: same shape as the
    // student device-token fallback above. Revoked sessions and inactive
    // instructors resolve to nobody.
    return this.db.prepare(`SELECT st.id, st.course_id AS courseId, COALESCE(st.preferred_name,st.display_name) AS displayName, st.preferred_name AS preferredName, st.pronouns
      FROM instructor_browser_sessions bs JOIN instructors st ON st.id=bs.instructor_id
      WHERE bs.session_token_hash=? AND bs.revoked_at IS NULL AND st.active=1`).get(tokenHash) || null
  }

  instructorForBrowserSession(token, { now = new Date().toISOString(), maxAgeMs = 30 * 86400 * 1000 } = {}) {
    if (!token) return null
    const cutoff = new Date(Date.parse(now) - maxAgeMs).toISOString()
    return this.db.prepare(`SELECT st.id, st.course_id AS courseId, COALESCE(st.preferred_name,st.display_name) AS displayName,
      st.preferred_name AS preferredName, st.pronouns FROM instructor_browser_sessions bs JOIN instructors st ON st.id=bs.instructor_id
      WHERE bs.session_token_hash=? AND bs.revoked_at IS NULL AND bs.created_at>? AND st.active=1`)
      .get(hashEnrollmentToken(token), cutoff) || null
  }

  listInstructors(courseId) { return this.db.prepare('SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName FROM instructors WHERE course_id=? AND active=1 ORDER BY display_name').all(courseId) }

  /**
   * Is this principal a member of a course's instructors group?
   *
   * The group IS the relation: membership is read off the instructors table,
   * never off a role string on the request and never off a bearer level. A
   * principal that carries no instructor id is not a member — there is no
   * second way in.
   */
  isInstructorOf(principal, courseId) {
    if (principal?.role !== 'instructor' || !principal.instructorId || !courseId) return false
    if (principal.courseId && principal.courseId !== courseId) return false
    const row = this.getInstructor(principal.instructorId)
    return Boolean(row && row.active !== 0 && row.courseId === courseId)
  }

  createDeviceTransfer({ id = crypto.randomUUID(), studentId, courseId, transferCode, challenge = null, createdAt = new Date().toISOString(), expiresAt }) {
    const student = this.getStudent(studentId)
    if (!student || !student.active || student.courseId !== courseId) throw new Error('student not found in course')
    this.db.prepare(`INSERT INTO student_device_credentials(id,student_id,transfer_code_hash,challenge,created_at,expires_at)
      VALUES (?,?,?,?,?,?)`).run(id, studentId, hashEnrollmentToken(transferCode), challenge, createdAt, expiresAt)
    return { id, studentId, courseId, createdAt, expiresAt }
  }

  /**
   * Mint a one-time browser handoff for an instructor of this course.
   *
   * The caller proves instructor identity by presenting the instructor's own
   * per-person token; the code proves nothing until it is redeemed once. Only
   * the code's hash is persisted — the token is verified at mint time and then
   * dropped, never stored beside the handoff. Short-lived by the caller's
   * expiry; consumed (marked redeemed) at first use. The instructor's
   * long-lived token is never touched: the setup CLI keeps the value it
   * minted with through the same-run gated calls and after, and the fresh
   * session value rides back only as the HttpOnly cookie.
   */
  createInstructorBrowserHandoff({ id = crypto.randomUUID(), instructorId, courseId, transferCode, instructorToken, createdAt = new Date().toISOString(), expiresAt }) {
    const instructor = this.getInstructor(instructorId)
    if (!instructor || instructor.active === 0 || instructor.courseId !== courseId) throw new Error('instructor not found in course')
    if (!instructorToken) throw new Error('instructor token is required')
    const presented = this.instructorForToken(instructorToken)
    if (!presented || presented.id !== instructorId) throw new Error('instructor token does not match instructor')
    this.db.prepare(`INSERT INTO instructor_browser_handoffs(id,instructor_id,transfer_code_hash,created_at,expires_at)
      VALUES (?,?,?,?,?)`).run(id, instructorId, hashEnrollmentToken(transferCode), createdAt, expiresAt)
    return { id, instructorId, courseId, createdAt, expiresAt }
  }

  /**
   * Consume a handoff code, minting the redeeming browser its own session.
   *
   * The session insert and the handoff consume happen inside ONE transaction:
   * the row is marked redeemed only beside the session row that names it, so
   * a replayed code meets `used` rather than a second identity, and a failed
   * insert rolls the consume back with it — the code stays redeemable and no
   * session exists. Validation failures return a status; an insert failure
   * THROWS, and the caller must surface that without setting any cookie.
   * Returns no token value: the raw session value lives only in the caller's
   * hands (they generated it) and then in the browser's HttpOnly cookie.
   */
  redeemInstructorBrowserHandoff({ courseId, transferCode, sessionToken, embeddedSessionToken = null, now = new Date().toISOString() }) {
    if (!sessionToken) throw new Error('session token is required')
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT dc.id,dc.instructor_id AS instructorId,dc.expires_at AS expiresAt,dc.redeemed_at AS redeemedAt,
        st.course_id AS courseId,st.active
        FROM instructor_browser_handoffs dc JOIN instructors st ON st.id=dc.instructor_id
        WHERE dc.transfer_code_hash=?`).get(hashEnrollmentToken(transferCode))
      if (!row || row.courseId !== courseId || !row.active) return { status: 'invalid' }
      if (row.redeemedAt) return { status: 'used' }
      if (new Date(row.expiresAt).getTime() <= new Date(now).getTime()) return { status: 'expired' }
      // Plain prepares, not nested transactions: both writes below commit or
      // roll back together with the consume. createInstructorBrowserSession
      // throws on a collision, which aborts this transaction whole.
      this.createInstructorBrowserSession({ instructorId: row.instructorId, handoffId: row.id, sessionToken, createdAt: now })
      if (embeddedSessionToken) this.createInstructorBrowserSession({ instructorId: row.instructorId, handoffId: row.id, sessionToken: embeddedSessionToken, createdAt: now })
      const result = this.db.prepare(`UPDATE instructor_browser_handoffs
        SET redeemed_at=? WHERE id=? AND redeemed_at IS NULL`)
        .run(now, row.id)
      if (!result.changes) return { status: 'used' }
      return { status: 'redeemed', instructor: this.getInstructor(row.instructorId) }
    })()
  }

  /**
   * `courseId` null accepts the code for whichever class it was made in. A code
   * an editor asked for carries that editor's challenge, and only the editor
   * that holds the matching `verifier` can use it, whoever else sees the link.
   */
  redeemDeviceTransfer({ courseId = null, transferCode, verifier = null, enrollmentToken, now = new Date().toISOString() }) {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT dc.id,dc.student_id AS studentId,dc.expires_at AS expiresAt,dc.redeemed_at AS redeemedAt,dc.challenge,
        st.course_id AS courseId,st.active
        FROM student_device_credentials dc JOIN students st ON st.id=dc.student_id
        WHERE dc.transfer_code_hash=?`).get(hashEnrollmentToken(transferCode))
      if (!row || (courseId !== null && row.courseId !== courseId) || !row.active) return { status: 'invalid' }
      if (row.challenge && row.challenge !== crypto.createHash('sha256').update(String(verifier)).digest('base64url')) return { status: 'invalid' }
      if (row.redeemedAt) return { status: 'used' }
      if (new Date(row.expiresAt).getTime() <= new Date(now).getTime()) return { status: 'expired' }
      const result = this.db.prepare(`UPDATE student_device_credentials
        SET device_token_hash=?,redeemed_at=? WHERE id=? AND redeemed_at IS NULL`)
        .run(hashEnrollmentToken(enrollmentToken), now, row.id)
      if (!result.changes) return { status: 'used' }
      return { status: 'redeemed', student: this.getStudent(row.studentId) }
    })()
  }

  issueStudentPasskeySession({ id = crypto.randomUUID(), studentId, courseId, enrollmentToken, now = new Date().toISOString() }) {
    const student = this.getStudent(studentId)
    if (!student || !student.active || student.courseId !== courseId) throw new Error('student not found in course')
    this.db.prepare(`INSERT INTO student_device_credentials(id,student_id,transfer_code_hash,device_token_hash,created_at,expires_at,redeemed_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      id,
      studentId,
      hashEnrollmentToken(`passkey:${id}`),
      hashEnrollmentToken(enrollmentToken),
      now,
      now,
      now,
    )
    return student
  }

  createWebAuthnChallenge({ id = crypto.randomUUID(), courseId, kind, challenge, principalType = null, principalId = null, expectedOrigin, expectedRpId, createdAt = new Date().toISOString(), expiresAt }) {
    this.db.prepare('DELETE FROM classroom_webauthn_challenges WHERE expires_at <= ? OR consumed_at IS NOT NULL').run(createdAt)
    this.db.prepare(`INSERT INTO classroom_webauthn_challenges(id,course_id,kind,challenge,principal_type,principal_id,expected_origin,expected_rp_id,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      courseId,
      kind,
      challenge,
      principalType,
      principalId,
      expectedOrigin,
      expectedRpId,
      createdAt,
      expiresAt,
    )
    return { id, courseId, kind, challenge, expectedOrigin, expectedRpId, createdAt, expiresAt }
  }

  consumeWebAuthnChallenge({ courseId, kind, challenge, principalType = null, principalId = null, now = new Date().toISOString() }) {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT id, course_id AS courseId, kind, challenge,
        principal_type AS principalType, principal_id AS principalId,
        expected_origin AS expectedOrigin, expected_rp_id AS expectedRpId,
        created_at AS createdAt, expires_at AS expiresAt, consumed_at AS consumedAt
        FROM classroom_webauthn_challenges WHERE challenge=?`).get(String(challenge || ''))
      if (!row || row.courseId !== courseId || row.kind !== kind) return { status: 'invalid' }
      if (kind === 'register' && (row.principalType !== principalType || row.principalId !== principalId)) {
        return { status: 'invalid' }
      }
      if (row.consumedAt) return { status: 'used' }
      if (new Date(row.expiresAt).getTime() <= new Date(now).getTime()) return { status: 'expired' }
      const updated = this.db.prepare(`UPDATE classroom_webauthn_challenges
        SET consumed_at=? WHERE id=? AND consumed_at IS NULL`).run(now, row.id)
      if (!updated.changes) return { status: 'used' }
      return { status: 'consumed', challenge: row }
    })()
  }

  listPasskeys({ courseId, principalType, principalId }) {
    return this.db.prepare(`SELECT id, course_id AS courseId, principal_type AS principalType,
      principal_id AS principalId, credential_id AS credentialId, rp_id AS rpId,
      transports_json AS transportsJson, label, created_at AS createdAt
      FROM classroom_passkeys
      WHERE ${PASSKEYS_OF_ONE} AND revoked_at IS NULL
      ORDER BY created_at DESC`).all({ courseId, principalType, principalId }).map((row) => ({
      id: row.id,
      courseId: row.courseId,
      principalType: row.principalType,
      principalId: row.principalId,
      credentialId: row.credentialId,
      rpId: row.rpId,
      transports: row.transportsJson ? JSON.parse(row.transportsJson) : [],
      label: row.label,
      createdAt: row.createdAt,
    }))
  }

  savePasskey({ id = crypto.randomUUID(), courseId, principalType, principalId, userHandle, credentialId, rpId, publicKeyJwk, alg, signCount = 0, transports = [], label = 'Passkey', createdAt = new Date().toISOString(), maxPerPrincipal = 20 }) {
    return this.db.transaction(() => {
      if (this.listPasskeys({ courseId, principalType, principalId }).length >= maxPerPrincipal) {
        const err = new Error(`Passkey limit reached (maximum ${maxPerPrincipal} active passkeys per account)`)
        err.code = 'PASSKEY_LIMIT_REACHED'
        throw err
      }
      const cleanLabel = String(label || 'Passkey').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Passkey'
      const cleanTransports = Array.isArray(transports) ? transports : []
      this.db.prepare(`INSERT INTO classroom_passkeys(id,course_id,principal_type,principal_id,user_handle,credential_id,rp_id,public_key_jwk,alg,sign_count,transports_json,label,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id,
        courseId,
        principalType,
        principalId,
        userHandle,
        credentialId,
        rpId,
        JSON.stringify(publicKeyJwk),
        alg,
        signCount,
        JSON.stringify(cleanTransports),
        cleanLabel,
        createdAt,
      )
      return {
        id,
        courseId,
        principalType,
        principalId,
        credentialId,
        rpId,
        transports: cleanTransports,
        label: cleanLabel,
        createdAt,
      }
    })()
  }

  findActivePasskey({ courseId, rpId, credentialId }) {
    const row = this.db.prepare(`SELECT id, course_id AS courseId, principal_type AS principalType,
      principal_id AS principalId, user_handle AS userHandle, credential_id AS credentialId,
      rp_id AS rpId, public_key_jwk AS publicKeyJwk, alg, sign_count AS signCount,
      transports_json AS transportsJson, label, created_at AS createdAt
      FROM classroom_passkeys
      WHERE (course_id=@courseId OR principal_type='student') AND rp_id=@rpId AND credential_id=@credentialId AND revoked_at IS NULL
      ORDER BY course_id=@courseId DESC`)
      .get({ courseId, rpId, credentialId })
    if (!row) return null
    return {
      ...row,
      publicKeyJwk: JSON.parse(row.publicKeyJwk),
      transports: row.transportsJson ? JSON.parse(row.transportsJson) : [],
    }
  }

  recordPasskeyUse({ id, signCount }) {
    this.db.prepare(`UPDATE classroom_passkeys SET sign_count=? WHERE id=? AND revoked_at IS NULL`)
      .run(signCount, id)
  }

  revokePasskey({ id, courseId, principalType, principalId, revokedAt = new Date().toISOString() }) {
    const result = this.db.prepare(`UPDATE classroom_passkeys
      SET revoked_at=@revokedAt WHERE id=@id AND ${PASSKEYS_OF_ONE} AND revoked_at IS NULL`)
      .run({ revokedAt, id, courseId, principalType, principalId })
    return result.changes > 0
  }

  upsertAssignment({ id, courseId, title, dueAt, solutionsDocKey = null, solutionsVersion = null, templateDocKey = null, templateVersion = null, sourceDocKey = null, handoutDocKey = null, handoutFilter = null, solutionFilter = null, bookPageFile = null }) {
    this.db.prepare(`INSERT INTO assignments(id,course_id,title,due_at,solutions_doc_key,solutions_version,template_doc_key,template_version,source_doc_key,handout_doc_key,handout_filter,solution_filter,book_page_file)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id,title=excluded.title,due_at=excluded.due_at,
      solutions_doc_key=excluded.solutions_doc_key,solutions_version=excluded.solutions_version,
      template_doc_key=COALESCE(assignments.template_doc_key,excluded.template_doc_key),
      template_version=COALESCE(assignments.template_version,excluded.template_version),
      source_doc_key=excluded.source_doc_key,handout_doc_key=excluded.handout_doc_key,
      handout_filter=excluded.handout_filter,solution_filter=excluded.solution_filter,
      book_page_file=COALESCE(excluded.book_page_file,assignments.book_page_file)`)
      .run(id, courseId, title, dueAt, solutionsDocKey, solutionsVersion, templateDocKey, templateVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter, bookPageFile)
    return this.getAssignment(id)
  }
  /** Move a homework's due date, and nothing else about it. */
  setDueDate(courseId, id, dueAt) {
    return this.db.prepare('UPDATE assignments SET due_at=? WHERE id=? AND course_id=?').run(dueAt, id, courseId).changes ? this.getAssignment(id) : null
  }
  /** Take away a homework nobody has handed in. Anything typed for it stays, and is there if it is added again. */
  removeUnusedAssignment(courseId, id) {
    return this.db.prepare(`DELETE FROM assignments WHERE id=? AND course_id=? AND NOT EXISTS (SELECT 1 FROM submissions WHERE assignment_id=assignments.id)
      AND NOT EXISTS (SELECT 1 FROM hand_ins WHERE assignment_id=assignments.id)`).run(id, courseId).changes > 0
  }
  getAssignment(id) { return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
    solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
    source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
    book_page_file AS bookPageFile FROM assignments WHERE id=?`).get(id) || null }
  listAssignments(courseId) { return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
    solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
    source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
    book_page_file AS bookPageFile FROM assignments WHERE course_id=? ORDER BY due_at`).all(courseId) }
  listAllAssignments() { return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
    solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
    source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
    book_page_file AS bookPageFile FROM assignments ORDER BY due_at`).all() }
  hasMissingSolutionAlert(assignmentId, dueAt) {
    return !!this.db.prepare('SELECT 1 FROM missing_solution_alerts WHERE assignment_id=? AND due_at=?').get(assignmentId, dueAt)
  }
  recordMissingSolutionAlert(assignmentId, dueAt, alertedAt = new Date().toISOString()) {
    this.db.prepare(`INSERT INTO missing_solution_alerts(assignment_id,due_at,alerted_at)
      VALUES (?,?,?) ON CONFLICT(assignment_id) DO UPDATE SET due_at=excluded.due_at,alerted_at=excluded.alerted_at`)
      .run(assignmentId, dueAt, alertedAt)
  }

  // Received metadata is a view of submitted work, never an assignment row or
  // authority to enroll somebody, publish solutions, or set a deadline.
  workAssignment(id, courseId, { studentId = null } = {}) {
    const assignment = this.getAssignment(id)
    if (assignment?.courseId === courseId) return assignment
    const received = this.db.prepare(`SELECT s.assignment_id AS id, COALESCE(s.title,s.assignment_id) AS title
      FROM submissions s JOIN students st ON st.id=s.student_id
      WHERE s.assignment_id=? AND st.course_id=? AND (? IS NULL OR s.student_id=?)
      ORDER BY s.submitted_at DESC LIMIT 1`).get(id, courseId, studentId, studentId)
    return received ? { ...received, courseId, dueAt: null } : null
  }

  listWorkAssignments(courseId, { studentId = null } = {}) {
    const registered = this.listAssignments(courseId)
    const ids = this.db.prepare(`SELECT DISTINCT s.assignment_id AS id FROM submissions s
      JOIN students st ON st.id=s.student_id WHERE st.course_id=? AND (? IS NULL OR s.student_id=?) AND st.made_up=0
      ORDER BY s.assignment_id`).all(courseId, studentId, studentId)
    const held = new Set(registered.map(item => item.id))
    return [...registered, ...ids.filter(item => !held.has(item.id)).map(item => this.workAssignment(item.id, courseId, { studentId }))]
  }
  /**
   * The assignments for which this document carries the worked answers.
   *
   * Two documents do: the solutions render, and the SOURCE — the master the
   * whole set is generated from, whose solution blocks are exactly what the
   * handout has blanked. Only the solutions render was matched here, so the
   * master answered `{restricted: false, allowed: true}` to anybody, and the
   * class link pointed straight at it. The gate was on one of the two documents
   * that hold the answers.
   *
   * Named for what it asks rather than for one of its two answers: a source doc
   * is not a solutions doc, and calling this `assignmentsForSolutionsDoc` while
   * it matched both is how one word comes to mean two things.
   */
  assignmentsForSolutionBearingDoc(docKey) {
    if (!docKey) return []
    return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
      solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
      source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
      book_page_file AS bookPageFile
      FROM assignments WHERE solutions_doc_key=? OR source_doc_key=? ORDER BY due_at`).all(docKey, docKey)
  }

  /** Does any course use this document? Its students may write on its shared layer. */
  isCourseDoc(docKey) {
    return !!this.db.prepare('SELECT 1 FROM assignments WHERE ? IN (solutions_doc_key, template_doc_key, source_doc_key, handout_doc_key)').get(docKey)
  }
  assignmentsForHandoutDoc(docKey) {
    if (!docKey) return []
    return this.db.prepare('SELECT id,course_id AS courseId,template_file AS templateFile FROM assignments WHERE handout_doc_key=?').all(docKey)
  }

  /**
   * The assignment a book page IS, if it is one.
   *
   * Setup records the rendered page on its assignment, so a chapter of the book
   * and a piece of homework are the same thing named two ways. Asked of the
   * record rather than parsed out of the path, because a page is homework
   * because an assignment says so and for no other reason.
   */
  assignmentForBookPage(bookPageFile, courseId) {
    if (!bookPageFile || !courseId) return null
    return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
      solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
      source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
      book_page_file AS bookPageFile
      FROM assignments WHERE book_page_file=? AND course_id=?`).get(bookPageFile, courseId) || null
  }

  /**
   * May this reader see the solutions for ONE assignment?
   *
   * The whole rule, in one place: an instructor may; a student of the course may
   * once the homework is due, handed in or not; nobody else may. Anyone with no role at all
   * — which is what the static site and a logged-out reader look like here —
   * falls through the student branch and is refused, so the default is withheld
   * rather than shown.
   *
   * Named so the serving path can ask it about the one assignment a requested
   * page belongs to. `solutionDocumentAccess` answers the same question over a
   * SET of assignments — for a document that several may bear — and now asks
   * this per member rather than restating the rule.
   *
   * `forStudent` in `routes/classroom.mjs` decides the same thing for the
   * assignment API and is deliberately left alone: it does not compare courses,
   * and folding it in here would tighten that endpoint as a side effect of a
   * serving change.
   */
  maySeeSolutionsFor(assignment, principal, now = Date.now()) {
    if (!assignment) return false
    if (this.isInstructorOf(principal, assignment.courseId)) return true
    if (principal?.role !== 'student') return false
    if (assignment.courseId !== principal.courseId) return false
    const opens = solutionsOpenAt(assignment)
    return opens !== null && now >= opens
  }

  solutionDocumentAccess(docKey, principal) {
    const assignments = this.assignmentsForSolutionBearingDoc(docKey)
    if (assignments.length === 0) return { restricted: false, allowed: true, assignments }
    // An instructor of ANY bearing assignment may read: the document carries
    // answers for each, and membership in one is enough.
    if (principal?.role !== 'student') {
      const member = assignments.some(assignment => this.isInstructorOf(principal, assignment.courseId))
      return { restricted: true, allowed: member, assignments }
    }
    const allowed = assignments.some(assignment => this.maySeeSolutionsFor(assignment, principal))
    return { restricted: true, allowed, assignments }
  }

  /**
   * Whose handed-in work this document is, or null when it is not a submission.
   *
   * Read off `content_ref` — the string the submit path wrote, and the same one
   * the document is served under. Deliberately not parsed out of the name: it is
   * `submission-<assignment>-<student>`, both halves may contain a `-`, and no
   * parse can recover the split.
   */
  submissionDocumentOwner(docKey) {
    if (!docKey) return null
    return this.db.prepare(`SELECT s.assignment_id AS assignmentId,s.student_id AS studentId,st.course_id AS courseId,
      s.grading_status AS gradingStatus,s.page_path AS pagePath,s.title,s.archive_file IS NOT NULL AS received
      FROM submissions s JOIN students st ON st.id=s.student_id WHERE s.content_ref=?`).get(docKey) || null
  }

  /**
   * Whether a caller may read one classroom document — solutions or submission.
   *
   * One answer, because `/docs` and `/api/projects/:name` each have a single
   * place to ask. Solutions open once you have handed something in; a submission
   * is the student's own and opens to nobody else in the class.
   *
   * What needs gating is access to student information. `classroomRoomAccess`
   * in `shared/classroom-rooms.mjs` applies that to the sync rooms and refuses
   * one student a look at another's layer. A handed-in assignment is the same
   * student information over HTTP — measured on the live course box, the shared
   * read token every classmate holds returned another student's rendered
   * homework and the photograph attached to it.
   */
  documentAccess(docKey, principal) {
    const submission = this.submissionDocumentOwner(docKey)
    // A source project can carry both public chapters and gated solution
    // variants. Project-level access cannot distinguish them: gating the
    // project makes the whole book, including its front door, unreadable.
    // Solution variants are gated by their requested output file in the docs
    // serving path; this project-level check protects student submissions.
    if (!submission) return { restricted: false, allowed: true }
    return { restricted: true, allowed: this.mayReadStudentWork(principal, submission), submission }
  }

  /**
   * Whether a caller may read one student's work for one assignment.
   *
   * The rule already existed as `canReadStudent` in `routes/classroom.mjs`,
   * deciding it for the submission ROW. The document, the index, the history and
   * the sync room now ask the same question, so it lives here and that function
   * calls it — one encoding, rather than a second one that drifts.
   *
   * A classmate reaches it only where the roster already says so: the owner's
   * `layerScope` is `common`, which is an explicit opt-in and never the default.
   * Narrowing that to owner-and-instructor would have been a product change
   * smuggled in under a privacy fix.
   */
  mayReadStudentWork(principal, { studentId, courseId }) {
    if (this.isInstructorOf(principal, courseId)) return true
    if (principal?.role !== 'student') return false
    if (principal.studentId === studentId) return true
    const owner = this.getStudent(studentId)
    return owner?.active === 1
      && owner.courseId === principal.courseId
      && courseId === principal.courseId
      && owner.layerScope === 'common'
  }

  freezeTemplate(assignmentId, { templateDocKey, templateVersion, templateFile = null, templateSourceFile = null,
    templateSourceEnvironment = null, templateArchiveFile = null, templateSha256 = null, templateBuildTree = null }) {
    if (!templateDocKey || !templateVersion) throw new Error('templateDocKey and templateVersion are required')
    const assignment = this.getAssignment(assignmentId)
    if (!assignment) throw new Error('assignment not found')
    if (assignment.templateDocKey || assignment.templateVersion) {
      if (assignment.templateDocKey === templateDocKey && assignment.templateVersion === templateVersion
        && assignment.templateFile === templateFile && assignment.templateSourceFile === templateSourceFile
        && assignment.templateSourceEnvironment === templateSourceEnvironment && assignment.templateArchiveFile === templateArchiveFile
        && assignment.templateSha256 === templateSha256 && assignment.templateBuildTree === templateBuildTree) return assignment
      throw new Error('assignment template is already frozen')
    }
    this.db.prepare('UPDATE assignments SET template_doc_key=?,template_version=?,template_file=?,template_source_file=?,template_source_environment=?,template_archive_file=?,template_sha256=?,template_build_tree=? WHERE id=?')
      .run(templateDocKey, templateVersion, templateFile, templateSourceFile, templateSourceEnvironment, templateArchiveFile, templateSha256, templateBuildTree, assignmentId)
    return this.getAssignment(assignmentId)
  }

  submit({ assignmentId, studentId, contentRef, answerIds = null, pagePath = null, title = null, archiveFile = null, sha256 = null, buildFailed = false, pressedAt = null, press = null, submittedAt = new Date().toISOString() }) {
    return this.db.transaction(() => {
      if (archiveFile) {
        // The same press again is the same hand-in, sent by somebody whose first
        // answer was lost: its receipt stands and nothing is reset, even when
        // another has come in since. So are the same bytes as the current one.
        const handIns = this.handIns(assignmentId, studentId)
        const inPlace = this.db.prepare('SELECT archive_file AS archiveFile FROM submissions WHERE assignment_id=? AND student_id=?').get(assignmentId, studentId)?.archiveFile
        const current = handIns.find(handIn => handIn.archiveFile === inPlace)
        const again = handIns.find(handIn => handIn.sha256 === sha256 && handIn.presses.includes(press)) || (sha256 && current?.sha256 === sha256 && current)
        this.#rememberPress(press, studentId, again ? again.archiveFile : archiveFile, submittedAt)
        if (again) return { ...this.getSubmission(assignmentId, studentId), submittedAt: again.submittedAt, archiveFile: again.archiveFile, pagePath: again.pagePath, title: again.title }
        this.#recordHandIn({ archiveFile, assignmentId, studentId, contentRef, submittedAt, pagePath, title, sha256, buildFailed, pressedAt })
        // One that began to arrive before the current one was last handed in, but
        // took longer, is kept and does not take its place.
        if (current && this.#lastHandedIn(current) > submittedAt) return { ...this.getSubmission(assignmentId, studentId), submittedAt, archiveFile, pagePath, title }
      }
      this.db.prepare(`INSERT INTO submissions(assignment_id,student_id,content_ref,submitted_at,grading_status,answer_ids,page_path,title,archive_file)
        VALUES (?,?,?,?, 'ungraded', ?, ?, ?, ?) ON CONFLICT(assignment_id,student_id) DO UPDATE SET
        content_ref=excluded.content_ref, submitted_at=excluded.submitted_at, grading_status='ungraded', graded_at=NULL, returned_at=NULL,
        answer_ids=excluded.answer_ids, page_path=excluded.page_path,title=excluded.title,archive_file=excluded.archive_file`)
        .run(assignmentId, studentId, contentRef, submittedAt, answerIds ? JSON.stringify(answerIds) : null, pagePath ?? null, title, archiveFile)
      // Deliberately without drafts. Submitting is student-callable and its
      // return value goes straight back to them, so asking for his unreturned
      // marks here handed them over in the response body — and re-uploading is
      // not an edge case, the student guide tells them they may do it as often
      // as they like before the deadline.
      //
      // Nothing needs them: the caller has just created a submission and there
      // is nothing of his to show yet. Removing the flag from the path is
      // stronger than getting each route that touches it right.
      return this.getSubmission(assignmentId, studentId)
    })()
  }

  /**
   * The assignment seen the way he marks it: one row per exercise, and for each
   * exercise every student's answer to it, in roster order.
   *
   * A student who did not answer a problem still appears, because "nobody
   * attempted question 4" is the thing worth seeing, and a list that silently
   * omits them hides it.
   */
  problems(assignmentId, courseId = this.getAssignment(assignmentId)?.courseId) {
    const assignment = this.workAssignment(assignmentId, courseId)
    if (!assignment) return null
    // Driven by the roster, not by the submissions table. Selecting from
    // submissions drops anyone who handed in nothing, so the class silently
    // shrinks: the flick-through reads "1 of 1" while the roster holds two, and
    // the student who submitted nothing is the one most worth arriving at.
    const rows = this.db.prepare(`SELECT st.id AS studentId, st.display_name AS displayName, st.layer_scope AS layerScope,
      s.content_ref AS contentRef, s.grading_status AS gradingStatus, s.answer_ids AS answerIds, s.page_path AS pagePath
      FROM students st LEFT JOIN submissions s
        ON s.student_id = st.id AND s.assignment_id = ?
      WHERE st.course_id = ? AND st.active = 1 AND st.made_up = 0
      ORDER BY st.display_name`).all(assignmentId, assignment.courseId)

    const parsed = rows.map(row => ({ ...row, answerIds: row.answerIds ? JSON.parse(row.answerIds) : [] }))
    // Order follows first appearance in a submission, which is the template's
    // order — every student's copy came from the same handout.
    const problemIds = []
    for (const row of parsed) for (const id of row.answerIds) if (!problemIds.includes(id)) problemIds.push(id)

    return {
      assignment,
      problems: problemIds.map(problemId => ({
        problemId,
        answers: parsed.map(row => ({
          studentId: row.studentId,
          displayName: row.displayName,
          layerScope: row.layerScope,
          contentRef: row.contentRef,
          // Where their rendered page is, when the submission carries its own.
          // Null means "ask the project", which is the only behaviour that ever
          // existed — the marking surface falls back to `pageFiles[0]`.
          pagePath: row.pagePath ?? null,
          // Same word the gradebook uses, so the two surfaces do not describe
          // the same student differently.
          gradingStatus: row.gradingStatus ?? 'not-submitted',
          // The anchor into that student's rendered page. Anchoring beats
          // slicing their HTML apart: the id is a contract the template sets,
          // the surrounding markup is Quarto's business.
          anchor: row.answerIds.includes(problemId) ? problemId : null,
        })),
      })),
    }
  }

  addFeedback({ id = crypto.randomUUID(), assignmentId, studentId, title, text, attached = true, createdAt = new Date().toISOString() }) {
    this.db.prepare(`INSERT INTO feedback_marks(id,assignment_id,student_id,title,text,attached,visibility,created_at)
      VALUES (?,?,?,?,?,?, 'instructor-draft',?)`).run(id, assignmentId, studentId, title, text, attached ? 1 : 0, createdAt)
    return id
  }

  setStatus(assignmentId, studentId, status, now = new Date().toISOString()) {
    if (!STATUSES.has(status)) throw new Error(`invalid grading status: ${status}`)
    const result = this.db.prepare(`UPDATE submissions SET grading_status=?, graded_at=CASE WHEN ? IN ('graded','returned') THEN COALESCE(graded_at,?) ELSE graded_at END,
      returned_at=CASE WHEN ?='returned' THEN ? ELSE returned_at END WHERE assignment_id=? AND student_id=?`)
      .run(status, status, now, status, now, assignmentId, studentId)
    if (!result.changes) throw new Error('submission not found')
    return this.getSubmission(assignmentId, studentId, { includeDrafts: true })
  }

  returnFeedback(assignmentId, studentId, now = new Date().toISOString()) {
    return this.db.transaction(() => {
      this.db.prepare(`UPDATE feedback_marks SET visibility='returned', returned_at=?
        WHERE assignment_id=? AND student_id=? AND attached=1 AND visibility='instructor-draft'`).run(now, assignmentId, studentId)
      return this.setStatus(assignmentId, studentId, 'returned', now)
    })()
  }

  getSubmission(assignmentId, studentId, { includeDrafts = false } = {}) {
    const row = this.db.prepare(`SELECT assignment_id AS assignmentId,student_id AS studentId,content_ref AS contentRef,
      submitted_at AS submittedAt,grading_status AS gradingStatus,graded_at AS gradedAt,returned_at AS returnedAt,
      answer_ids AS answerIds,page_path AS pagePath,title,archive_file AS archiveFile,archive_file IS NOT NULL AS received
      FROM submissions WHERE assignment_id=? AND student_id=?`).get(assignmentId, studentId)
    if (!row) return null
    const marks = this.db.prepare(`SELECT id,title,text,attached,visibility,created_at AS createdAt,returned_at AS returnedAt
      FROM feedback_marks WHERE assignment_id=? AND student_id=? ${includeDrafts ? '' : "AND visibility='returned'"} ORDER BY created_at`)
      .all(assignmentId, studentId).map(mark => ({ ...mark, attached: !!mark.attached }))
    return { ...row, received: !!row.received, answerIds: row.answerIds ? JSON.parse(row.answerIds) : [], feedback: marks, handIns: this.handIns(assignmentId, studentId) }
  }

  /** Every hand-in of one student's in one homework, newest first. */
  handIns(assignmentId, studentId) {
    return this.db.prepare(`SELECT archive_file AS archiveFile,submitted_at AS submittedAt,page_path AS pagePath,title,sha256,build_failed AS buildFailed,pressed_at AS pressedAt
      FROM hand_ins WHERE problem IS NULL AND assignment_id=? AND student_id=? ORDER BY submitted_at DESC, rowid DESC`)
      .all(assignmentId, studentId).map(row => ({ ...row, buildFailed: !!row.buildFailed, presses: this.#pressesOf(row.archiveFile) }))
  }

  /**
   * Keep work that something was odd about, without touching what the student
   * has in that homework already. Sent again, it keeps its first receipt.
   */
  keepOddHandIn({ archiveFile, assignmentId, studentId, contentRef, pagePath = null, title = null, sha256, problem, pressedAt = null, press = null, submittedAt = new Date().toISOString() }) {
    return this.db.transaction(() => {
      const again = this.db.prepare('SELECT archive_file AS archiveFile,submitted_at AS submittedAt FROM hand_ins WHERE student_id=? AND assignment_id=? AND sha256=? AND problem IS NOT NULL').get(studentId, assignmentId, sha256)
      this.#rememberPress(press, studentId, again ? again.archiveFile : archiveFile, submittedAt)
      if (again) return again
      this.db.prepare(`INSERT INTO hand_ins(archive_file,assignment_id,student_id,content_ref,submitted_at,page_path,title,sha256,problem,pressed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(archiveFile, assignmentId, studentId, contentRef, submittedAt, pagePath, title, sha256, problem, pressedAt)
      return { archiveFile, submittedAt }
    })()
  }

  /** Work waiting to be put in its place: a class's own students', and anybody's for one of its homeworks. */
  needsSorting(courseId, { studentId = null } = {}) {
    return this.db.prepare(`SELECT h.archive_file AS archiveFile,h.assignment_id AS assignmentId,h.student_id AS studentId,h.content_ref AS contentRef,
        h.submitted_at AS submittedAt,h.page_path AS pagePath,h.title,h.problem,h.pressed_at AS pressedAt,COALESCE(st.preferred_name,st.display_name) AS displayName,st.university_login AS universityLogin
      FROM hand_ins h JOIN students st ON st.id=h.student_id LEFT JOIN assignments a ON a.id=h.assignment_id
      WHERE h.problem IS NOT NULL AND h.sorted_at IS NULL AND st.made_up=0 AND (st.course_id=@courseId OR a.course_id=@courseId)
        AND (@studentId IS NULL OR h.student_id=@studentId) ORDER BY h.submitted_at`).all({ courseId, studentId })
      // Most likely the same person's own row in this class, by person or by email.
      .map(row => ({ ...row, likelyStudentId: (this.getStudent(row.studentId).courseId === courseId ? row.studentId
        : this.studentOfPerson(this.personOf(row.studentId).personId, courseId)?.id || this.getStudent(`${courseId}:${row.universityLogin}`)?.id) || null }))
  }

  /**
   * Put work in its place: `copy` is the same file, already stored for the
   * student and homework it belongs to. It arrives there at the time it was
   * first handed in, and is the one to mark unless they handed in later.
   */
  placeHandIn(archiveFile, { assignmentId, studentId, contentRef, copy, pagePath, answerIds, title, buildFailed }) {
    return this.db.transaction(() => {
      const odd = this.db.prepare('SELECT submitted_at AS submittedAt,sha256,pressed_at AS pressedAt FROM hand_ins WHERE archive_file=? AND problem IS NOT NULL AND sorted_at IS NULL').get(archiveFile)
      if (!odd) return null
      this.db.prepare('UPDATE hand_ins SET sorted_at=?, sorted_into=? WHERE archive_file=?').run(new Date().toISOString(), copy, archiveFile)
      const placed = { assignmentId, studentId, contentRef, answerIds, pagePath, title, archiveFile: copy, sha256: odd.sha256, buildFailed, submittedAt: odd.submittedAt, pressedAt: odd.pressedAt }
      this.submit(placed)
      return this.getSubmission(assignmentId, studentId)
    })()
  }

  #recordHandIn({ archiveFile, assignmentId, studentId, contentRef, submittedAt, pagePath, title, sha256, buildFailed, pressedAt }) {
    this.db.prepare(`INSERT INTO hand_ins(archive_file,assignment_id,student_id,content_ref,submitted_at,page_path,title,sha256,build_failed,pressed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(archiveFile, assignmentId, studentId, contentRef, submittedAt, pagePath, title, sha256, buildFailed ? 1 : 0, pressedAt)
  }

  #rememberPress(press, studentId, archiveFile, beganAt) {
    if (press) this.db.prepare('INSERT OR IGNORE INTO hand_in_presses(press,student_id,archive_file,began_at) VALUES (?,?,?,?)').run(press, studentId, archiveFile, beganAt)
  }

  /** When a hand-in was last handed in on purpose: its own time, or that of a later press of the same work. */
  #lastHandedIn({ archiveFile, submittedAt }) {
    const { last } = this.db.prepare('SELECT MAX(began_at) AS last FROM hand_in_presses WHERE archive_file=?').get(archiveFile)
    return last > submittedAt ? last : submittedAt
  }

  #pressesOf(archiveFile) {
    return this.db.prepare('SELECT press FROM hand_in_presses WHERE archive_file=?').all(archiveFile).map(row => row.press)
  }

  /** Everything of one student's kept under a homework's name, odd or not, for somebody asking whether it arrived. */
  receipts(assignmentId, studentIds) {
    const find = this.db.prepare('SELECT archive_file AS archiveFile,sha256,submitted_at AS submittedAt,problem FROM hand_ins WHERE assignment_id=? AND student_id=? ORDER BY submitted_at DESC')
    return studentIds.flatMap(id => find.all(assignmentId, id)).map(({ archiveFile, ...row }) => ({ ...row, presses: this.#pressesOf(archiveFile) }))
  }

  submissionArtifact(contentRef) {
    return this.db.prepare('SELECT archive_file AS archiveFile,page_path AS pagePath,title FROM submissions WHERE content_ref=? AND archive_file IS NOT NULL').get(contentRef) ?? null
  }

  // `studentId` narrows the same query to one person rather than being a second
  // one. Everything below — cells, states, counts — is then computed by the code
  // that computes it for the whole class, so a student's view of their own
  // status cannot drift from what the instructor is looking at.
  status(courseId, { studentId = null } = {}) {
    const students = this.listStudents(courseId).filter(student => studentId === null || student.id === studentId)
    const assignments = this.listWorkAssignments(courseId, { studentId })
    const lookup = this.db.prepare(`SELECT assignment_id AS assignmentId,student_id AS studentId,content_ref AS contentRef,
      submitted_at AS submittedAt,grading_status AS gradingStatus,page_path AS pagePath,archive_file IS NOT NULL AS received,
      COALESCE((SELECT build_failed FROM hand_ins WHERE hand_ins.archive_file=submissions.archive_file),0) AS buildFailed,
      (SELECT pressed_at FROM hand_ins WHERE hand_ins.archive_file=submissions.archive_file) AS pressedAt FROM submissions
      WHERE student_id IN (SELECT id FROM students WHERE course_id=?)`).all(courseId)
    const byKey = new Map(lookup.map(row => [`${row.assignmentId}\0${row.studentId}`, row]))
    const rows = students.map(student => ({
      ...student,
      assignments: assignments.map(assignment => {
        const submission = byKey.get(`${assignment.id}\0${student.id}`)
        return submission ? { assignmentId: assignment.id, state: submission.gradingStatus, ...submission, received: !!submission.received, buildFailed: !!submission.buildFailed, late: isLate(assignment, submission.submittedAt) } : { assignmentId: assignment.id, state: 'not-submitted' }
      }),
    }))
    const cells = rows.flatMap(row => row.assignments)
    const expected = studentId === null ? this.classList(courseId) : []
    const names = student => (person => person === student.universityLogin || person.split('@')[0] === student.universityLogin)
    if (expected.length) for (const row of rows) row.onClassList = expected.some(person => names(row)(person.email))
    const notJoined = expected.filter(person => !students.some(student => names(student)(person.email)))
    return { ...(expected.length ? { notJoined } : {}), ...(studentId === null ? { withoutPlace: this.withoutPlace(courseId) } : {}), needsSorting: this.needsSorting(courseId, { studentId }), course: this.getCourse(courseId), assignments, rows, counts: {
      missing: cells.filter(x => x.state === 'not-submitted').length,
      ungraded: cells.filter(x => x.state === 'ungraded').length,
      graded: cells.filter(x => x.state === 'graded').length,
      returned: cells.filter(x => x.state === 'returned').length,
    } }
  }

  listDraftLibrary(assignmentId, studentId, { questionId = null } = {}) {
    const rows = questionId == null
      ? this.db.prepare(`SELECT question_id AS questionId, id, kind, seq, path, mime_type AS mimeType, name, data, meta_json AS metaJson, removed, created_at AS createdAt
          FROM classroom_draft_library
          WHERE assignment_id=? AND student_id=?
          ORDER BY question_id, seq, created_at`).all(assignmentId, studentId)
      : this.db.prepare(`SELECT question_id AS questionId, id, kind, seq, path, mime_type AS mimeType, name, data, meta_json AS metaJson, removed, created_at AS createdAt
          FROM classroom_draft_library
          WHERE assignment_id=? AND student_id=? AND question_id=?
          ORDER BY seq, created_at`).all(assignmentId, studentId, questionId)
    return rows.map(({ metaJson, ...row }) => ({ ...row, meta: metaJson ? JSON.parse(metaJson) : null, removed: row.removed === 1 }))
  }

  addDraftLibraryItem({ assignmentId, studentId, questionId, id, kind, pathForSeq = null, mimeType = null, name = null, data, meta = null, createdAt = new Date().toISOString() }) {
    return this.db.transaction(() => {
      const existing = this.db.prepare(`SELECT question_id AS questionId, id, kind, seq, path, mime_type AS mimeType, name, data, meta_json AS metaJson, removed, created_at AS createdAt
        FROM classroom_draft_library
        WHERE assignment_id=? AND student_id=? AND question_id=? AND id=?`).get(assignmentId, studentId, questionId, id)
      if (existing) {
        const { metaJson, ...row } = existing
        return { ...row, meta: metaJson ? JSON.parse(metaJson) : null, removed: row.removed === 1 }
      }
      const groupKinds = kind === 'table' ? ['table'] : ['photo', 'plot', 'pdf']
      const placeholders = groupKinds.map(() => '?').join(',')
      const maxRow = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS maxSeq
        FROM classroom_draft_library
        WHERE assignment_id=? AND student_id=? AND question_id=? AND kind IN (${placeholders})`).get(assignmentId, studentId, questionId, ...groupKinds)
      const seq = (maxRow?.maxSeq || 0) + 1
      const path = typeof pathForSeq === 'function' ? pathForSeq(seq) : pathForSeq
      const metaJson = meta == null ? null : JSON.stringify(meta)
      this.db.prepare(`INSERT INTO classroom_draft_library
        (assignment_id, student_id, question_id, id, kind, seq, path, mime_type, name, data, meta_json, removed, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?)`).run(assignmentId, studentId, questionId, id, kind, seq, path ?? null, mimeType, name, data, metaJson, createdAt)
      return { questionId, id, kind, seq, path: path ?? null, mimeType, name, data, meta: meta ?? null, removed: false, createdAt }
    })()
  }

  /** An answer's handwriting, which stays one item however often it changes. Returns it when this changed it. */
  putDraftLibraryDrawing(assignmentId, studentId, questionId, { id, data, pathForSeq }) {
    const known = this.listDraftLibrary(assignmentId, studentId, { questionId }).find(item => item.id === id)
    if (known?.data === data && !known.removed) return null
    if (!known) return this.addDraftLibraryItem({ assignmentId, studentId, questionId, id, kind: 'photo', mimeType: 'image/svg+xml', data, pathForSeq, meta: { handwriting: true } })
    this.db.prepare(`UPDATE classroom_draft_library SET data=?, removed=0
      WHERE assignment_id=? AND student_id=? AND question_id=? AND id=?`).run(data, assignmentId, studentId, questionId, id)
    return { ...known, data, removed: false }
  }

  removeDraftLibraryItem(assignmentId, studentId, questionId, id) {
    this.db.prepare(`UPDATE classroom_draft_library
      SET removed=1
      WHERE assignment_id=? AND student_id=? AND question_id=? AND id=? AND removed=0`).run(assignmentId, studentId, questionId, id)
    return this.listDraftLibrary(assignmentId, studentId, { questionId })
  }

  getDraftLibraryAttachmentByPath(assignmentId, studentId, filePath) {
    const row = this.db.prepare(`SELECT question_id AS questionId, id, kind, seq, path, mime_type AS mimeType, name, data, meta_json AS metaJson, removed, created_at AS createdAt
      FROM classroom_draft_library
      WHERE assignment_id=? AND student_id=? AND path=?
      LIMIT 1`).get(assignmentId, studentId, filePath)
    if (!row) return null
    const { metaJson, ...rest } = row
    return { ...rest, meta: metaJson ? JSON.parse(metaJson) : null, removed: rest.removed === 1 }
  }
}
