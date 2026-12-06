-- hw-notebook.lua
-- Formats .callout-exercise / .callout-answer divs cleanly and injects the
-- standalone notebook-core + localStandaloneAdapter runtime script into
-- rendered HTML pages.
--
-- IMPORTANT: Solution stripping MUST happen pre-render (via render-handout.mjs
-- / strip-solutions.mjs) BEFORE Quarto runs knitr so solution-only R chunks
-- never execute. As defense-in-depth only, this filter also drops any
-- .callout-solution / .solution div if withhold-solutions is not explicitly
-- false.

local withhold_solutions = true
local omit_starter = false
local notebook_script = nil
local pdfjs_base = nil
local student_qmd_file = nil
local assets_manifest_file = nil

local function stringify_meta(val)
  if val == nil then return nil end
  return pandoc.utils.stringify(val)
end

local function read_file(path)
  local fh = io.open(path, "rb")
  if not fh then return nil end
  local content = fh:read("*a")
  fh:close()
  return content
end

local function escape_attr(s)
  return tostring(s or "")
    :gsub("&", "&amp;")
    :gsub('"', "&quot;")
    :gsub("<", "&lt;")
    :gsub(">", "&gt;")
end

local function escape_script_body(s)
  return tostring(s or ""):gsub("</([Ss][Cc][Rr][Ii][Pp][Tt])", "<\\/%1")
end

local function titled_callout(div, callout_type, default_title, collapse)
  local title = default_title
  if div.content[1] ~= nil and div.content[1].t == "Header" then
    title = div.content[1]
    div.content:remove(1)
  end
  return quarto.Callout({
    type = callout_type,
    content = div,
    title = title,
    collapse = collapse,
  })
end

function Meta(meta)
  if meta["withhold-solutions"] == false or stringify_meta(meta["withhold-solutions"]) == "false" then
    withhold_solutions = false
  end
  if meta["omit-starter"] == true or stringify_meta(meta["omit-starter"]) == "true" then
    omit_starter = true
  end
  notebook_script = stringify_meta(meta["hw-notebook-script"])
  pdfjs_base = stringify_meta(meta["hw-notebook-pdfjs-base"])
  student_qmd_file = stringify_meta(meta["hw-notebook-student-qmd"])
  assets_manifest_file = stringify_meta(meta["hw-notebook-assets-manifest"])

  if quarto.doc.is_format("html") then
    local script_src = notebook_script
    if not script_src or script_src == "" then
      local ext_assets = quarto.utils.resolve_path("assets/classroom-notebook.js")
      if read_file(ext_assets) ~= nil then
        quarto.doc.add_html_dependency({
          name = "hw-notebook-runtime",
          version = "0.1.0",
          scripts = {
            {
              path = "assets/classroom-notebook.js",
              afterBody = true,
              attribs = { ["data-hw-notebook"] = "true" },
            },
          },
          resources = {
            { name = "assets/pdfjs", path = "assets/pdfjs" },
          },
        })
      end
    else
      local attrs = ' src="' .. escape_attr(script_src) .. '" data-hw-notebook'
      if pdfjs_base and pdfjs_base ~= "" then
        attrs = attrs .. ' data-pdfjs-base="' .. escape_attr(pdfjs_base) .. '"'
      end
      quarto.doc.include_text("after-body", "<script" .. attrs .. "></script>")
    end

    if student_qmd_file and student_qmd_file ~= "" then
      local qmd = read_file(student_qmd_file)
      if qmd ~= nil then
        quarto.doc.include_text(
          "after-body",
          '<script type="application/x-quarto-qmd" data-hw-notebook-source>\n'
            .. escape_script_body(qmd)
            .. "\n</script>"
        )
      end
    end

    if assets_manifest_file and assets_manifest_file ~= "" then
      local manifest = read_file(assets_manifest_file)
      if manifest ~= nil then
        quarto.doc.include_text(
          "after-body",
          '<script type="application/json" data-hw-notebook-assets>\n'
            .. escape_script_body(manifest)
            .. "\n</script>"
        )
      end
    end
  end
end

function Div(div)
  if div.classes:includes("callout-starter") then
    if omit_starter then
      return {}
    end
    return quarto.Callout({
      type = "note",
      content = div.content,
      title = "Template",
    })
  end
  if div.classes:includes("callout-exercise") then
    return titled_callout(div, "exercise", "", false)
  end
  if div.classes:includes("callout-solution") or div.classes:includes("solution") then
    if withhold_solutions then
      return {}
    end
    return titled_callout(div, "solution", "Solution", true)
  end
end

function Proof(proof)
  if withhold_solutions and proof.type == "Solution" then
    return {}
  end
end

return {
  { Meta = Meta },
  { Div = Div, Proof = Proof },
}
