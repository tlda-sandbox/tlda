-- tlda-notebook.lua
-- Standalone interactive Quarto notebook filter (`format: tlda-notebook-html`).
--
-- Runs directly during plain `quarto render` with ZERO pre-render wrapper and
-- ZERO homework (`#ans-*`) callouts required:
--   1. Reads the live `.qmd` source from `quarto.doc.input_file` and embeds it
--      with its exact basename (no leading newline before YAML `---`).
--   2. Discovers and registers declared/referenced relative CSV/data/image/R
--      assets so both browser WebR and `.zip` exports stay self-contained.
--   3. Preserves saved outputs and saved data provenance for unsupported
--      browser engines (e.g. `{julia}`, `{python}`) without executing them.
--   4. Injects the standalone `assets/tlda-notebook.js` bundle while keeping
--      `assets/pdfjs/` strictly opt-in (avoiding 6.6 MB bloat on ordinary docs).

local function stringify_meta(val)
  if val == nil then return nil end
  if type(val) == "string" then return val end
  if type(val) == "boolean" then return val and "true" or "false" end
  return pandoc.utils.stringify(val)
end

local function is_truthy_meta(val)
  if val == true then return true end
  local s = stringify_meta(val)
  return s == "true" or s == "yes" or s == "1"
end

local function read_file(path)
  if not path or path == "" then return nil end
  local fh = io.open(path, "rb")
  if not fh then return nil end
  local content = fh:read("*a")
  fh:close()
  return content
end

local function file_exists(path)
  if not path or path == "" then return false end
  local fh = io.open(path, "rb")
  if not fh then return false end
  fh:close()
  return true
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

local function trim(s)
  return tostring(s or ""):match("^%s*(.-)%s*$")
end

local function unquote(s)
  local t = trim(s)
  if (#t >= 2) and ((t:sub(1, 1) == '"' and t:sub(-1) == '"') or (t:sub(1, 1) == "'" and t:sub(-1) == "'")) then
    return t:sub(2, -2)
  end
  return t
end

local function normalize_rel_path(raw)
  local s = trim(raw):gsub("\\", "/"):gsub("^%./", "")
  if s == "" or s:sub(1, 1) == "/" or s:find("%z") then return nil end
  if s:match("^[A-Za-z][A-Za-z0-9+.-]*:") or s:sub(1, 2) == "//" then return nil end
  s = s:gsub("[?#].*$", "")
  if s == "" then return nil end
  for seg in s:gmatch("[^/]+") do
    if seg == "." or seg == ".." then return nil end
  end
  -- Never bundle WASM or runtime binaries as notebook data assets.
  local lower = s:lower()
  if lower:match("%.wasm$") or lower:match("%.wasm%.gz$") or lower:match("^pdfjs/") or lower:match("/pdfjs/")
      or lower:match("tlda%-notebook%.js$") or lower:match("classroom%-notebook%.js$") then
    return nil
  end
  return s
end

local function split_dirname_basename(path)
  local norm = tostring(path or ""):gsub("\\", "/")
  local dir, base = norm:match("^(.*)/([^/]+)$")
  if not dir then return ".", norm end
  if dir == "" then dir = "/" end
  return dir, base
end

local function join_path(a, b)
  if a == "." or a == "" then return b end
  if a:sub(-1) == "/" then return a .. b end
  return a .. "/" .. b
end

local function encode_json(value)
  if quarto and quarto.json and quarto.json.encode then
    return quarto.json.encode(value)
  end
  -- Minimal pure-Lua JSON fallback
  local function esc_str(str)
    return '"' .. tostring(str)
      :gsub("\\", "\\\\")
      :gsub('"', '\\"')
      :gsub("\n", "\\n")
      :gsub("\r", "\\r")
      :gsub("\t", "\\t") .. '"'
  end
  local function ser(v)
    local t = type(v)
    if v == nil then return "null" end
    if t == "boolean" then return v and "true" or "false" end
    if t == "number" then return tostring(v) end
    if t == "string" then return esc_str(v) end
    if t == "table" then
      local is_array = true
      local n = 0
      for k, _ in pairs(v) do
        if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
          is_array = false
          break
        end
        if k > n then n = k end
      end
      local parts = {}
      if is_array then
        for i = 1, n do parts[#parts + 1] = ser(v[i]) end
        return "[" .. table.concat(parts, ",") .. "]"
      else
        local keys = {}
        for k in pairs(v) do keys[#keys + 1] = tostring(k) end
        table.sort(keys)
        for _, k in ipairs(keys) do
          parts[#parts + 1] = esc_str(k) .. ":" .. ser(v[k])
        end
        return "{" .. table.concat(parts, ",") .. "}"
      end
    end
    return "null"
  end
  return ser(value)
end

local function list_dir_safe(dir)
  if not pandoc or not pandoc.system or not pandoc.system.list_directory then return {} end
  local ok, entries = pcall(pandoc.system.list_directory, dir)
  if not ok or type(entries) ~= "table" then return {} end
  return entries
end

local function glob_to_lua_pattern(glob)
  local escaped = glob:gsub("([%^%$%(%)%%%.%[%]%+%-%?])", "%%%1")
  escaped = escaped:gsub("%*", "[^/]*")
  return "^" .. escaped .. "$"
end

local function collect_asset_spec(spec, input_dir, asset_set)
  local clean = normalize_rel_path(spec)
  if not clean then return end
  -- Simple single-directory wildcard like `results/*.csv` or `*.csv`
  if clean:find("%*") then
    local dir_part, pattern_part = clean:match("^(.*)/([^/]+)$")
    local search_dir = dir_part and join_path(input_dir, dir_part) or input_dir
    local pat = glob_to_lua_pattern(pattern_part or clean)
    for _, name in ipairs(list_dir_safe(search_dir)) do
      if name:match(pat) then
        local rel = dir_part and (dir_part .. "/" .. name) or name
        local norm = normalize_rel_path(rel)
        if norm and file_exists(join_path(input_dir, norm)) then
          asset_set[norm] = true
        end
      end
    end
    return
  end

  local full = join_path(input_dir, clean)
  if file_exists(full) then
    asset_set[clean] = true
    return
  end
  -- If `clean` is a directory (e.g. `results/` or `data`), collect immediate files inside it.
  local dir_clean = clean:gsub("/+$", "")
  local entries = list_dir_safe(join_path(input_dir, dir_clean))
  for _, name in ipairs(entries) do
    local rel = normalize_rel_path(dir_clean .. "/" .. name)
    if rel and file_exists(join_path(input_dir, rel)) then
      asset_set[rel] = true
    end
  end
end

local function collect_meta_list(val, out)
  if val == nil then return end
  if type(val) == "table" and pandoc.utils.type(val) == "List" then
    for _, item in ipairs(val) do
      local s = stringify_meta(item)
      if s and s ~= "" then out[#out + 1] = s end
    end
  elseif type(val) == "table" and #val > 0 and pandoc.utils.type(val) ~= "Inlines" and pandoc.utils.type(val) ~= "Blocks" then
    for _, item in ipairs(val) do
      local s = stringify_meta(item)
      if s and s ~= "" then out[#out + 1] = s end
    end
  else
    local s = stringify_meta(val)
    if s and s ~= "" then out[#out + 1] = s end
  end
end

local function scan_qmd_for_relative_assets(qmd, input_dir, asset_set)
  local exts = {
    csv = true, tsv = true, json = true, rds = true, rdata = true,
    wav = true, txt = true, r = true, svg = true, png = true,
    jpg = true, jpeg = true, webp = true,
  }
  local function consider(candidate)
    local rel = normalize_rel_path(candidate)
    if not rel then return end
    local ext = rel:match("%.([A-Za-z0-9]+)$")
    if not ext or not exts[ext:lower()] then return end
    if file_exists(join_path(input_dir, rel)) then
      asset_set[rel] = true
    end
  end

  -- Quoted string paths in code/YAML: "data.csv", 'results/summary.csv', "R/style.R"
  for match in qmd:gmatch('"([^"\r\n]+)"') do consider(match) end
  for match in qmd:gmatch("'([^'\r\n]+)'") do consider(match) end
  -- Markdown links/images: ![Plot](photos/plot-01.svg), [data](data.csv)
  for match in qmd:gmatch("%]%(([^)%s\r\n]+)") do consider(match) end
end

local function split_lines(text)
  local lines = {}
  local norm = tostring(text or ""):gsub("\r\n", "\n")
  for line in (norm .. "\n"):gmatch("(.-)\n") do
    lines[#lines + 1] = line
  end
  if #lines > 0 and lines[#lines] == "" then
    lines[#lines] = nil
  end
  return lines
end

local function parse_inline_list(raw)
  local t = trim(raw)
  if t == "" then return {} end
  local out = {}
  if t:sub(1, 1) == "[" and t:sub(-1) == "]" then
    for item in t:sub(2, -2):gmatch("[^,]+") do
      local v = unquote(item)
      if v ~= "" then out[#out + 1] = v end
    end
    return out
  end
  local single = unquote(t)
  if single ~= "" then out[#out + 1] = single end
  return out
end

local function extract_saved_outputs_from_qmd(qmd, input_dir, meta_saved_outputs, asset_set)
  local lines = split_lines(qmd)
  local saved_map = {}
  local i = 1
  -- Skip leading YAML frontmatter if present
  if lines[1] and lines[1]:match("^%-%-%-%s*$") then
    i = 2
    while i <= #lines do
      if lines[i]:match("^%-%-%-%s*$") then
        i = i + 1
        break
      end
      i = i + 1
    end
  end

  local exec_index = 0
  while i <= #lines do
    local ticks, info = lines[i]:match("^(```+)(.*)$")
    if ticks then
      local fence_len = #ticks
      local info_trimmed = trim(info)
      local exec_engine = info_trimmed:match("^{([A-Za-z][A-Za-z0-9_-]*)[%s,}]")
      local dotted_engine = not exec_engine and info_trimmed:match("^{%.([A-Za-z][A-Za-z0-9_-]*)[%s,}]") or nil
      local bare_engine = (not exec_engine and not dotted_engine) and info_trimmed:match("^([A-Za-z][A-Za-z0-9_-]*)") or nil
      local engine = exec_engine or dotted_engine or bare_engine
      local header_id = info_trimmed:match("#([A-Za-z0-9_-]+)")
      if header_id then header_id = header_id:gsub("^cell%-", "") end
      local start_body = i + 1
      i = i + 1
      local close_pat = "^" .. string.rep("`", fence_len) .. "+%s*$"
      while i <= #lines and not lines[i]:match(close_pat) do
        i = i + 1
      end
      local end_body = i - 1

      if engine then
        local eng_lower = engine:lower()
        local label = header_id
        local saved_data = {}
        local saved_output = nil
        local saved_provenance = nil
        local code_lines = {}
        local in_options = true
        local collecting_data = false

        -- Also check header attributes on `{.julia #sim-phase saved-data="..." saved-output="..."}`
        local hdr_data = info_trimmed:match('saved%-data%s*=%s*"([^"]*)"') or info_trimmed:match("saved%-data%s*=%s*'([^']*)'")
        if hdr_data and hdr_data ~= "" then
          for _, item in ipairs(parse_inline_list(hdr_data)) do saved_data[#saved_data + 1] = item end
        end
        local hdr_out = info_trimmed:match('saved%-output%s*=%s*"([^"]*)"') or info_trimmed:match("saved%-output%s*=%s*'([^']*)'")
        if hdr_out and hdr_out ~= "" then saved_output = hdr_out end
        local hdr_prov = info_trimmed:match('saved%-provenance%s*=%s*"([^"]*)"') or info_trimmed:match("saved%-provenance%s*=%s*'([^']*)'")
        if hdr_prov and hdr_prov ~= "" then saved_provenance = hdr_prov end

        for k = start_body, end_body do
          local ln = lines[k]
          if in_options and ln:match("^%s*#|") then
            local opt = ln:gsub("^%s*#|%s?", "")
            if collecting_data then
              local item = opt:match("^%s*%-%s+(.+)$")
              if item then
                local val = unquote(item)
                if val ~= "" then saved_data[#saved_data + 1] = val end
              else
                collecting_data = false
              end
            end
            if not collecting_data then
              local key, val = opt:match("^%s*([A-Za-z0-9_%-]+)%s*:%s*(.*)$")
              if key then
                local kl = key:lower()
                local vt = trim(val)
                if kl == "label" and vt ~= "" then
                  label = unquote(vt)
                elseif kl == "saved-data" or kl == "tlda-saved-data" then
                  if vt == "" then
                    collecting_data = true
                  else
                    for _, item in ipairs(parse_inline_list(vt)) do
                      saved_data[#saved_data + 1] = item
                    end
                  end
                elseif kl == "saved-output" or kl == "tlda-saved-output" then
                  saved_output = unquote(vt)
                elseif kl == "saved-provenance" or kl == "saved-source" or kl == "tlda-saved-provenance" then
                  saved_provenance = unquote(vt)
                end
              end
            end
          else
            in_options = false
            code_lines[#code_lines + 1] = ln
          end
        end

        local has_saved_meta = (#saved_data > 0) or (saved_output ~= nil and saved_output ~= "") or (saved_provenance ~= nil and saved_provenance ~= "")
        local is_counted_cell = (exec_engine ~= nil) or has_saved_meta
        local cell_id = label or ("chunk-" .. tostring(exec_index))
        if is_counted_cell then
          exec_index = exec_index + 1
        end

        if is_counted_cell and eng_lower ~= "r" and eng_lower ~= "webr" then
          local meta_entry = meta_saved_outputs and meta_saved_outputs[cell_id] or nil
          if meta_entry and type(meta_entry) == "table" then
            if meta_entry["data"] then collect_meta_list(meta_entry["data"], saved_data) end
            if meta_entry["data-files"] then collect_meta_list(meta_entry["data-files"], saved_data) end
            if not saved_output and meta_entry["output"] then saved_output = stringify_meta(meta_entry["output"]) end
            if not saved_provenance and meta_entry["provenance"] then saved_provenance = stringify_meta(meta_entry["provenance"]) end
          end

          -- Normalize & register declared saved-data files into the asset manifest
          local resolved_data = {}
          local seen_data = {}
          for _, raw_data in ipairs(saved_data) do
            if raw_data:find("%*") then
              local tmp = {}
              collect_asset_spec(raw_data, input_dir, tmp)
              local sorted = {}
              for k in pairs(tmp) do sorted[#sorted + 1] = k end
              table.sort(sorted)
              for _, rel in ipairs(sorted) do
                if not seen_data[rel] then
                  seen_data[rel] = true
                  resolved_data[#resolved_data + 1] = rel
                  asset_set[rel] = true
                end
              end
            else
              local rel = normalize_rel_path(raw_data)
              if rel and not seen_data[rel] then
                seen_data[rel] = true
                resolved_data[#resolved_data + 1] = rel
                if file_exists(join_path(input_dir, rel)) then
                  asset_set[rel] = true
                end
              end
            end
          end

          local output_html = nil
          local output_image = nil
          local output_text = nil
          if saved_output and saved_output ~= "" then
            local rel_out = normalize_rel_path(saved_output)
            local full_out = rel_out and join_path(input_dir, rel_out) or nil
            if rel_out and full_out and file_exists(full_out) then
              local lower = rel_out:lower()
              if lower:match("%.svg$") or lower:match("%.png$") or lower:match("%.jpe?g$") or lower:match("%.webp$") then
                output_image = rel_out
                asset_set[rel_out] = true
              elseif lower:match("%.html?$") then
                output_html = read_file(full_out)
              else
                output_text = read_file(full_out)
              end
            else
              output_text = saved_output
            end
          end

          if #resolved_data > 0 or output_html or output_image or output_text then
            saved_map[cell_id] = {
              id = cell_id,
              engine = eng_lower,
              source = table.concat(code_lines, "\n"),
              provenance = saved_provenance or ("Published build (" .. eng_lower .. ")"),
              dataFiles = resolved_data,
              outputHtml = output_html,
              outputImage = output_image,
              outputText = output_text,
            }
          end
        end
      end
    end
    i = i + 1
  end

  return saved_map
end

local active_saved_outputs = {}

function Meta(meta)
  if not quarto.doc.is_format("html") then
    return
  end

  local cfg = type(meta["tlda-notebook"]) == "table" and meta["tlda-notebook"] or {}
  local notebook_script = stringify_meta(meta["tlda-notebook-script"]) or stringify_meta(cfg["script"])
  local pdfjs_base = stringify_meta(meta["tlda-notebook-pdfjs-base"]) or stringify_meta(cfg["pdfjs-base"])
  local enable_pdfjs = is_truthy_meta(meta["tlda-notebook-pdfjs"]) or is_truthy_meta(cfg["pdfjs"]) or is_truthy_meta(cfg["pdf-crop"])
  local notebook_id = stringify_meta(meta["tlda-notebook-id"]) or stringify_meta(cfg["id"])
  local editable_scope = stringify_meta(meta["tlda-notebook-scope"]) or stringify_meta(cfg["editable-scope"]) or "document"

  local input_file = quarto.doc.input_file
  if (not input_file or input_file == "") and PANDOC_STATE and PANDOC_STATE.input_files and PANDOC_STATE.input_files[1] then
    input_file = PANDOC_STATE.input_files[1]
  end
  local input_dir, source_filename = split_dirname_basename(input_file or "notebook.qmd")
  local qmd = read_file(input_file)

  -- Collect relative assets from YAML `tlda-notebook.assets`, Quarto `resources`,
  -- static source references, and saved-output chunk metadata.
  local asset_set = {}
  local declared_specs = {}
  collect_meta_list(meta["tlda-notebook-assets"], declared_specs)
  collect_meta_list(cfg["assets"], declared_specs)
  collect_meta_list(cfg["resources"], declared_specs)
  collect_meta_list(meta["resources"], declared_specs)
  for _, spec in ipairs(declared_specs) do
    collect_asset_spec(spec, input_dir, asset_set)
  end

  local saved_outputs = {}
  if qmd then
    scan_qmd_for_relative_assets(qmd, input_dir, asset_set)
    saved_outputs = extract_saved_outputs_from_qmd(qmd, input_dir, cfg["saved-outputs"], asset_set)
  end

  local sorted_assets = {}
  for rel in pairs(asset_set) do
    sorted_assets[#sorted_assets + 1] = rel
  end
  table.sort(sorted_assets)

  -- Register discovered relative assets in document `meta.resources` as well as
  -- mirroring into `quarto.project.output_directory`, so both Quarto's native
  -- post-render resource mover (`output-dir: docs`) and single-file renders
  -- preserve every relative CSV/SVG/photo/script subpath.
  if #sorted_assets > 0 then
    local existing_res = {}
    local res_list = pandoc.MetaList({})
    if meta["resources"] ~= nil then
      if pandoc.utils and pandoc.utils.type and pandoc.utils.type(meta["resources"]) == "List" then
        for _, item in ipairs(meta["resources"]) do
          res_list[#res_list + 1] = item
          local s = stringify_meta(item)
          if s and s ~= "" then existing_res[s] = true end
        end
      else
        res_list[#res_list + 1] = meta["resources"]
        local s = stringify_meta(meta["resources"])
        if s and s ~= "" then existing_res[s] = true end
      end
    end
    for _, rel in ipairs(sorted_assets) do
      if not existing_res[rel] then
        res_list[#res_list + 1] = pandoc.MetaString(rel)
        existing_res[rel] = true
      end
    end
    meta["resources"] = res_list
  end

  -- When rendering inside a Quarto project with a separate `output-dir`
  -- (e.g. GitHub Pages `output-dir: docs`), mirror discovered relative assets
  -- into the output directory preserving relative subpaths (`results/*.csv`,
  -- `figures/*.csv`, `photos/*`) so static fetches & `.zip` exports never 404.
  local out_dir = quarto and quarto.project and quarto.project.output_directory or nil
  local proj_dir = quarto and quarto.project and quarto.project.directory or nil
  if out_dir and out_dir ~= "" then
    local norm_in = input_dir:gsub("\\", "/"):gsub("/+$", "")
    local norm_out = out_dir:gsub("\\", "/"):gsub("/+$", "")
    local rel_subdir = ""
    if proj_dir and proj_dir ~= "" then
      local norm_proj = proj_dir:gsub("\\", "/"):gsub("/+$", "")
      if norm_in:sub(1, #norm_proj + 1) == (norm_proj .. "/") then
        rel_subdir = norm_in:sub(#norm_proj + 2)
      end
    end
    local target_base = (rel_subdir ~= "") and join_path(norm_out, rel_subdir) or norm_out
    if target_base ~= norm_in then
      for _, rel in ipairs(sorted_assets) do
        local src = join_path(norm_in, rel)
        local dst = join_path(target_base, rel)
        local bytes = read_file(src)
        if bytes ~= nil then
          local dst_dir = split_dirname_basename(dst)
          if pandoc and pandoc.system and pandoc.system.make_directory then
            pcall(pandoc.system.make_directory, dst_dir, true)
          end
          local out_fh = io.open(dst, "wb")
          if out_fh then
            out_fh:write(bytes)
            out_fh:close()
          end
        end
      end
    end
  end

  -- Before anything is painted: the theme that is chosen in tlda, which this page
  -- can read where tlda serves it, and One with the device's light or dark anywhere else.
  quarto.doc.include_text("in-header", [[<script>
(() => {
  const root = document.documentElement, device = matchMedia('(prefers-color-scheme: dark)')
  const choose = () => {
    let family = '', scheme = 'system'
    try { family = localStorage.getItem('tlda-theme-family') || ''; scheme = localStorage.getItem('tlda-color-scheme') || 'system' } catch { /* not for this page to read */ }
    root.dataset.tldaFamily = family
    root.dataset.tldaScheme = scheme === 'dark' || (scheme !== 'light' && device.matches) ? 'dark' : 'light'
  }
  choose()
  device.addEventListener('change', choose)
  addEventListener('storage', choose)
  if (window.parent === window || !/[?&]_tldaShape=/.test(location.search)) return
  // tlda turns a page over that has no dark of its own.
  const own = () => { if (root.classList.contains('tlda-dark')) root.classList.remove('tlda-dark') }
  root.classList.add('in-tlda')
  own()
  new MutationObserver(own).observe(root, { attributeFilter: ['class'] })
})()
</script>]])

  -- Inject standalone runtime bundle (`assets/tlda-notebook.js`), keeping PDF.js strictly opt-in.
  local attribs = {
    ["data-tlda-notebook"] = "true",
    ["data-editable-scope"] = editable_scope,
    ["data-qmd-filename"] = source_filename,
  }
  if is_truthy_meta(meta["tlda-notebook-locked"]) or is_truthy_meta(cfg["locked"]) then
    attribs["data-locked"] = "true"
  end
  if notebook_id and notebook_id ~= "" then
    attribs["data-notebook-id"] = notebook_id
  end
  -- Only for a page published somewhere other than github.io, whose address says it.
  local repository = stringify_meta(cfg["repository"])
  if repository and repository ~= "" then
    attribs["data-repository"] = repository
  end
  if pdfjs_base and pdfjs_base ~= "" then
    attribs["data-pdfjs-base"] = pdfjs_base
  end

  if not notebook_script or notebook_script == "" then
    local ext_bundle = quarto.utils.resolve_path("assets/tlda-notebook.js")
    if file_exists(ext_bundle) then
      -- The reader's script loads this one the first time a piece is opened.
      local dep_resources = {
        { name = "tlda-notebook-editor.js", path = "assets/tlda-notebook-editor.js" },
      }
      if enable_pdfjs then
        local ext_pdfjs = quarto.utils.resolve_path("assets/pdfjs/pdf.min.mjs")
        if file_exists(ext_pdfjs) then
          dep_resources[#dep_resources + 1] = { name = "assets/pdfjs", path = "assets/pdfjs" }
          attribs["data-pdfjs-bundled"] = "true"
        end
      end
      local dep = {
        name = "tlda-notebook-runtime",
        version = "0.1.0",
        stylesheets = { "tlda-notebook.css" },
        scripts = {
          {
            path = "assets/tlda-notebook.js",
            afterBody = true,
            attribs = attribs,
          },
        },
      }
      dep.resources = dep_resources
      quarto.doc.add_html_dependency(dep)
    end
  else
    local attr_parts = { 'src="' .. escape_attr(notebook_script) .. '"' }
    for k, v in pairs(attribs) do
      attr_parts[#attr_parts + 1] = k .. '="' .. escape_attr(v) .. '"'
    end
    quarto.doc.include_text("after-body", "<script " .. table.concat(attr_parts, " ") .. "></script>")
  end

  -- Embed raw `.qmd` source with ZERO leading newline so YAML `---` begins at byte 0.
  if qmd then
    quarto.doc.include_text(
      "after-body",
      '<script type="application/x-quarto-qmd" data-tlda-notebook-source data-tlda-notebook-filename="'
        .. escape_attr(source_filename) .. '">'
        .. escape_script_body(qmd)
        .. "</script>"
    )
  end

  if #sorted_assets > 0 then
    quarto.doc.include_text(
      "after-body",
      '<script type="application/json" data-tlda-notebook-assets>'
        .. escape_script_body(encode_json(sorted_assets))
        .. "</script>"
    )
  end

  local has_saved = false
  for _ in pairs(saved_outputs) do
    has_saved = true
    break
  end
  if has_saved then
    active_saved_outputs = saved_outputs
    quarto.doc.include_text(
      "after-body",
      '<script type="application/json" data-tlda-notebook-saved-outputs>'
        .. escape_script_body(encode_json(saved_outputs))
        .. "</script>"
    )
  end

  return meta
end

-- Wrap knitr-safe `{.julia}` / saved-output code blocks in a `.cell` div and
-- strip leading `#|` metadata lines from the rendered code display so Reading
-- view renders cleanly with its saved output, without needing JuliaCall.
function CodeBlock(cb)
  if not quarto.doc.is_format("html") then return nil end
  local lines = split_lines(cb.text)
  local label = (cb.identifier and cb.identifier ~= "") and cb.identifier:gsub("^cell%-", "") or nil
  local has_meta = false
  local code_lines = {}
  local in_opts = true
  for _, ln in ipairs(lines) do
    if in_opts and ln:match("^%s*#|") then
      has_meta = true
      local opt = ln:gsub("^%s*#|%s?", "")
      local k, v = opt:match("^%s*([A-Za-z0-9_%-]+)%s*:%s*(.*)$")
      if k and k:lower() == "label" and trim(v) ~= "" then
        label = unquote(v)
      end
    else
      in_opts = false
      code_lines[#code_lines + 1] = ln
    end
  end
  if not label or not active_saved_outputs[label] then
    return nil
  end
  if has_meta then
    cb.text = table.concat(code_lines, "\n")
  end
  cb.identifier = ""
  return pandoc.Div(
    { cb },
    pandoc.Attr("cell-" .. label, { "cell" }, { ["data-tlda-saved-cell"] = label })
  )
end

return {
  { Meta = Meta },
  { CodeBlock = CodeBlock },
}
