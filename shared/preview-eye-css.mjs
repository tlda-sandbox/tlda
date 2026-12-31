// The link preview eye's look (src/previewEye.ts), for documents that do not
// load the app's stylesheet: rendered pages and decks (server/lib/html-injector.mjs)
// and the Paper ⇄ Lean column's frames. src/shapes/fleet-chat.css draws the
// same eye in the app.
//
// A subtle gray eye, the same glyph used elsewhere, is always there instead of
// appearing and disappearing. 𓁹 is U+13079, the eye that marks Look mode; it needs
// the Noto Egyptian Hieroglyphs face. Inside code and tables the eye takes no
// width, so linked text lines up with the surrounding content.
export const PREVIEW_EYE_CSS = [
  ".tlda-preview-eye{appearance:none;border:0;background:transparent;padding:0 2px;font-family:'Noto Sans Egyptian Hieroglyphs','Noto Sans EgyptHiero',sans-serif;font-size:10px;font-style:normal;font-weight:normal;line-height:1;color:currentColor;cursor:pointer;opacity:0.4;user-select:none;}",
  ".tlda-preview-eye::before{content:'\\13079';}",
  '.tlda-preview-eye:hover{opacity:0.9;}',
  ':is(pre,code,table) .tlda-preview-eye{display:inline-block;width:0;padding:0;position:relative;}',
  ':is(pre,code,table) .tlda-preview-eye::before{position:absolute;right:0;bottom:0.55em;font-size:9px;}',
].join('\n')
