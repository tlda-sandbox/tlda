// Post-render manifest generator for the halfass-book Quarto project extension.
// Emits `<output-dir>/halfass-manifest.json`, schema-compatible with
// `tlda-manifest.json` (version 1) plus separate `chapterNumber` and `kind`
// (`"chapter" | "deck" | "homework" | "page"`).

const outputDir = Deno.env.get("QUARTO_PROJECT_OUTPUT_DIR") || "_book";
const renderedFiles = (Deno.env.get("QUARTO_PROJECT_OUTPUT_FILES") || "")
  .split(/\r?\n/)
  .map((file) => file.trim())
  .filter((file) => file.endsWith(".html"));

// Leave an existing complete manifest intact during single-chapter / partial
// renders unless explicitly overridden.
const renderAll = Deno.env.get("QUARTO_PROJECT_RENDER_ALL") === "1";
const forceWrite = Deno.env.get("HALFASS_BOOK_WRITE_MANIFEST") === "1";
if (!renderAll && !forceWrite) Deno.exit(0);

const inspected = await new Deno.Command("quarto", {
  args: ["inspect"],
  stdout: "piped",
  stderr: "inherit",
}).output();
if (!inspected.success) {
  throw new Error("quarto inspect failed while generating halfass-manifest.json");
}

const config = JSON.parse(new TextDecoder().decode(inspected.stdout));
const bookEntries: Array<{ file?: string; text?: string }> =
  config?.config?.book?.render || [];
const sourceByOutput = new Map<string, string>();
for (const entry of bookEntries) {
  if (!entry?.file) continue;
  const out = entry.file.replace(/\.(qmd|md|ipynb)$/i, ".html");
  sourceByOutput.set(out, entry.file);
}

function relativeOutputFile(file: string): string {
  const normalized = file.replaceAll("\\", "/");
  const normalizedOutputDir = outputDir
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  const outputDirName =
    normalizedOutputDir.split("/").pop() || normalizedOutputDir;
  if (normalized.startsWith(`${normalizedOutputDir}/`)) {
    return normalized.slice(normalizedOutputDir.length + 1);
  }
  if (normalized.startsWith(`${outputDirName}/`)) {
    return normalized.slice(outputDirName.length + 1);
  }
  return normalized;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function textContent(html: string): string {
  return decodeEntities(
    html
      .replace(/<span[^>]*\bheader-section-number\b[^>]*>[\s\S]*?<\/span>/gi, "")
      .replace(/<span[^>]*\bchapter-number\b[^>]*>[\s\S]*?<\/span>/gi, "")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function extractTitleAndChapter(html: string, fallback: string): {
  title: string;
  chapterNumber: string | null;
} {
  // Match the page's own title block only, never sidebar navigation.
  const titleBlock = html.match(
    /<h1\b[^>]*\bclass=["'](?:[^"']*\s)?title(?:\s[^"']*)?["'][^>]*>([\s\S]*?)<\/h1>/i,
  )?.[1];
  const chapterNumberRaw = titleBlock?.match(
    /<span[^>]*\bclass=["'][^"']*\bchapter-number\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
  )?.[1];
  const chapterNumber = chapterNumberRaw
    ? decodeEntities(chapterNumberRaw.replace(/<[^>]+>/g, "")).trim() || null
    : null;
  const heading =
    titleBlock?.match(
      /<span[^>]*\bclass=["'][^"']*\bchapter-title\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    )?.[1] || titleBlock;
  const documentTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return {
    title: textContent(heading || documentTitle || fallback),
    chapterNumber,
  };
}

function classifyPageKind(
  html: string,
  file: string,
  sourceFile: string,
  chapterNumber: string | null,
): "chapter" | "deck" | "homework" | "page" {
  if (
    /<div\b[^>]*\bclass=["'][^"']*\breveal\b[^"']*["']/i.test(html) ||
    /(?:^|\/)(?:decks|slides)\//i.test(sourceFile)
  ) {
    return "deck";
  }
  if (
    /(?:^|\/)homework\//i.test(sourceFile) ||
    /(?:^|\/)(?:hw|homework)[-_]/i.test(sourceFile) ||
    /\bdata-hw-notebook\b/i.test(html) ||
    /\bcallout-exercise\b/i.test(html)
  ) {
    return "homework";
  }
  if (
    chapterNumber !== null ||
    /(?:^|\/)chapters\//i.test(sourceFile)
  ) {
    return "chapter";
  }
  if (file === "index.html") {
    return "page";
  }
  return "page";
}

const pages = [];
for (const renderedFile of renderedFiles) {
  const file = relativeOutputFile(renderedFile);
  const html = await Deno.readTextFile(`${outputDir}/${file}`);
  const sourceFile =
    sourceByOutput.get(file) || file.replace(/\.html$/i, ".qmd");
  const { title, chapterNumber } = extractTitleAndChapter(
    html,
    file.replace(/\.html$/i, ""),
  );
  const kind = classifyPageKind(html, file, sourceFile, chapterNumber);
  pages.push({
    file,
    title,
    chapterNumber,
    kind,
    source: {
      type: "project-source",
      format: sourceFile.endsWith(".ipynb")
        ? "ipynb"
        : sourceFile.endsWith(".md")
          ? "md"
          : "qmd",
      file: sourceFile,
    },
  });
}

await Deno.writeTextFile(
  `${outputDir}/halfass-manifest.json`,
  `${JSON.stringify({ version: 1, kind: "halfass-book", pages }, null, 2)}\n`,
);
