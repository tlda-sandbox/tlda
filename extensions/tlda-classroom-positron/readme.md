# tlda Classroom

Use tlda Classroom to prepare and hand in a Quarto homework assignment from
Positron, VS Code or Cursor.

**Submit** checks the open assignment, packages its complete folder, hands it in
directly, and confirms when it was received.

**Sync** brings the folder on your computer and the homework page on the class
website to the same homework, so you can work in either one. If you changed
different answers in the two places, you keep both changes. If you changed the
same answer, both versions stay in it for you to choose from. Sync needs Git to
be installed; you never have to use it yourself.

**Check this submission** catches problems that a rendered preview can hide:
an answer written below its answer box instead of inside it, or an image that is
referenced by the document but missing from the assignment folder or outside it.
It also warns, without stopping the hand-in, about an attached PDF that went
missing, and about a PDF in the folder that no answer box shows. A PDF in
image form that is missing still stops the hand-in until it is fixed or
explicitly overridden.

**Attach PDF** puts a PDF of your work — a scan or a typed copy — in the answer
box where the cursor is. It copies the file beside the document and inserts
`<embed src="file.pdf" />`, so the grader sees its pages inside that answer.
In visual mode, which does not tell extensions where the cursor is, it asks
which answer box instead, listing each by its id and the heading it sits under.
Dropping a PDF into an answer box in source mode does the same.

**Zip for submission** creates the same submission as a ZIP that you can upload
yourself.

Paste a photo into a Quarto document and tlda Classroom copies it beside the
document, inserts the image reference, and includes the photo in the submission.
Supported image formats are PNG, JPEG, GIF, WebP, SVG, HEIC, HEIF, TIFF, and
BMP. HEIC and HEIF files are included unchanged, but some previews and browsers
cannot display them; convert the photo to JPEG when it needs to display
everywhere.
