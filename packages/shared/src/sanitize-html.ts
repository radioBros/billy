// -----------------------------------------------------------------------------
// SERVER-SIDE HTML SANITIZING for admin-authored document header/footer fragments
// (branding documentHeaderHtml/FooterHtml, documents contractHeaderHtml/FooterHtml).
// Node-only (sanitize-html): import via the `@billy/shared/sanitize-html` subpath,
// never from the barrel and never from the web app. Applied on SAVE and again at
// RENDER time so values stored before this existed are safe without a rewrite.
// -----------------------------------------------------------------------------

import sanitizeHtml from "sanitize-html";
import type { LocalizedText } from "./localized-text.js";

const ALLOWED_TAGS = [
  "p", "div", "span", "br", "strong", "b", "em", "i", "u", "s",
  "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li",
  "table", "thead", "tbody", "tr", "td", "th",
  "img", "a", "hr", "small", "sup", "sub", "blockquote",
];

const GLOBAL_ATTRS = ["style", "class", "align"];

/** A style value is dropped entirely when it can execute or fetch active content. */
const UNSAFE_STYLE = /expression\s*\(|javascript\s*:|vbscript\s*:|@import|url\s*\(|behaviou?r\s*:|-moz-binding/iu;

const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);/iu;

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    "*": GLOBAL_ATTRS,
    td: [...GLOBAL_ATTRS, "colspan", "rowspan", "width", "height"],
    th: [...GLOBAL_ATTRS, "colspan", "rowspan", "width", "height"],
    table: [...GLOBAL_ATTRS, "width", "height"],
    img: [...GLOBAL_ATTRS, "src", "alt", "width", "height"],
    a: [...GLOBAL_ATTRS, "href", "title", "target"],
  },
  allowedSchemes: ["https", "http", "mailto", "tel"],
  allowedSchemesByTag: { img: ["https", "data"] },
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  transformTags: {
    "*": (tagName, attribs) => {
      const next = { ...attribs };
      if (next.style !== undefined && UNSAFE_STYLE.test(next.style)) delete next.style;
      if (tagName === "img" && next.src && /^data:/iu.test(next.src.trim()) && !SAFE_DATA_IMAGE.test(next.src.trim())) {
        delete next.src;
      }
      return { tagName, attribs: next };
    },
  },
};

/** Sanitize one HTML fragment against the document allow-list. */
export const sanitizeDocumentHtml = (html: string): string => sanitizeHtml(html, OPTIONS);

/** Sanitize a LocalizedText field: a plain string OR every value of a per-language map. */
export const sanitizeLocalizedHtml = <T extends LocalizedText>(field: T): T => {
  if (field == null) return field;
  if (typeof field === "string") return sanitizeDocumentHtml(field) as T;
  return Object.fromEntries(
    Object.entries(field).map(([k, v]) => [k, typeof v === "string" ? sanitizeDocumentHtml(v) : v]),
  ) as T;
};
