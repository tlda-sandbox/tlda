# What the class notebook does

The notebook began as the homework notebook in Classroom. This is what that
version did, written down before it was generalized, so nothing is lost when
homework moves onto this package. "Why" is the request behind a behaviour, where
the history shows one.

## Writing

1. An answer is written in place, inside its question's callout, on the rendered page.
2. Markdown and TeX, with highlighting; long writing gets a real editor, not a text field.
3. The rendered form shows math, images, tables, PDFs and each chunk's output. Why: "preview seems to hide R output" was reported as a fault.
4. Vim is one setting for every editor, prose and code, with a clear on/off, remembered between visits.
5. The answer box says "Answer" once, and `(your answer here)` lines are cleared.
6. Hovering an image link in the source for 300 ms shows a thumbnail.
7. An image's width is set on the rendered image and written to the source as `{width=…%}`. The old control was a slider; it is now a corner to drag.
8. Undo covers structural edits, including deleting a chunk.

## R chunks

9. A chunk can go anywhere in an answer, at the cursor, more than one per answer.
10. Thin rules above and below, no nested boxes, line numbers at the left, controls above the top rule.
11. Run, split at the cursor, merge up or down (only when offered), delete. Icons, not words.
12. `Mod-Enter` runs.
13. `#<1>` at a line's end is a code note: pushed to the right edge, matched to the numbered list below, and pressing its number highlights the line.
14. One R session for the whole page, so one problem can use another's results.
15. Nothing runs until asked. Outputs come back after a reload without running.
16. Stop, where the browser allows it.
17. Data frames print as tables; plots are SVG where Cairo is available.
18. Long output scrolls in its own window, with "Scroll to bottom" / "Scroll to top".
19. Browser-worker parallelism for `furrr`, with worker status.
20. An assignment's packages, setup code and data are loaded first; a setup failure is reported.
21. Audio exercises: `playback` and `sample_rate` give a player for the transformed clip.
22. Quarto Live exercise cells are replaced by the notebook's own chunks, and their setup code is kept.

## The + button and the Library

23. One `+`, fixed at the bottom right, above the app's own corner controls: R chunk, photo or PDF, and a separate camera button on phones.
24. The Library belongs to a question and holds photos, PDFs, plots and tables.
25. Controls sit over a thumbnail on hover, and always on touch: copy Markdown, insert at the cursor, crop, adjust an earlier crop, remove.
26. Copying answers on the icon itself. Why: status text at the foot of an answer looked like part of the answer.
27. A plot or table goes to the Library from its own corner, alone or with its Markdown copied.
28. Removing something still linked is refused, with the reason.
29. Crops keep the original, record page, rotation and version, and can be adjusted. SVG crops stay vector.
30. Size limits: 8 MB for photos, 16 MB for PDFs, with a plain message.
31. A failed upload offers Retry.

## Saving and moving work

32. Every edit saves without being run, on the device first and then the server. "Saved to server" appears only after the server says so.
33. Unsent edits survive a reload and are sent when the connection returns. A failed save offers Retry.
34. The Library refreshes from the server every few seconds and on focus, so a phone photo appears on the laptop.
35. A QR code opens the same homework on a phone. `?phone` shows one question at a time with Previous and Next.
36. Link to submission and hand-in.
37. Without a server, work is kept in the browser. If storage is refused, the page says so.
38. `.qmd` download, and a `.zip` that is the assignment's own handout with the answers filled in, its data, and every linked photo.
39. An instructor sees a preview that never touches a student's draft.

## In the app

40. Inside the canvas, `+`, notices and the crop window draw over the app's window, not the full-height page, and leave with the page.
41. Light and dark follow the reader's theme.
