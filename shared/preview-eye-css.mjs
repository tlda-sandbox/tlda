// The link preview eye's look (src/previewEye.ts), for documents that do not
// load the app's stylesheet: rendered pages and decks (server/lib/html-injector.mjs)
// and the Paper ⇄ Lean column's frames. src/shapes/fleet-chat.css draws the
// same eye in the app.
//
// Skip, 2026-12-10: "a subtler eye ... the eye like,of horus gray glyph we use
// other places. and instead of having it appear/dissapear it could just always
// be there". 𓁹 is U+13079, the eye that marks Look mode; it needs the Noto
// Egyptian Hieroglyphs face. Inside code the eye takes no width, so a code
// line's columns stay where they were.
export const PREVIEW_EYE_CSS = [
  ".tlda-preview-eye{appearance:none;border:0;background:transparent;padding:0 2px;font-family:'Noto Sans Egyptian Hieroglyphs','Noto Sans EgyptHiero',sans-serif;font-size:10px;font-style:normal;font-weight:normal;line-height:1;color:currentColor;cursor:pointer;opacity:0.4;user-select:none;}",
  ".tlda-preview-eye::before{content:'\\13079';}",
  '.tlda-preview-eye:hover{opacity:0.9;}',
  'pre .tlda-preview-eye,code .tlda-preview-eye{display:inline-block;width:0;padding:0;position:relative;}',
  'pre .tlda-preview-eye::before,code .tlda-preview-eye::before{position:absolute;right:0;bottom:0.55em;font-size:9px;}',
].join('\n')
