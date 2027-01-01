import { describe, expect, it } from "vitest";
import { sanitizeDocumentHtml, sanitizeLocalizedHtml } from "@billy/shared/sanitize-html";

describe("sanitizeDocumentHtml", () => {
  it("removes scripts, handlers and javascript: URLs", () => {
    const out = sanitizeDocumentHtml(
      '<p onclick="x()">Hi</p><script>alert(1)</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">l</a><iframe src="https://e.com"></iframe>',
    );
    expect(out).not.toMatch(/script|onclick|onerror|javascript:|iframe|alert/iu);
    expect(out).toContain("<p>Hi</p>");
  });

  it("strips forms, svg, object and embed", () => {
    const out = sanitizeDocumentHtml('<form><input name="a"></form><svg onload="x()"><circle/></svg><object data="x"></object><embed src="x">ok');
    expect(out).not.toMatch(/<(form|input|svg|object|embed)/iu);
    expect(out).toContain("ok");
  });

  it("keeps formatting, tables and safe inline styles", () => {
    const html = '<table style="width:100%"><tbody><tr><td colspan="2" align="right" style="color:#333;font-size:12px"><strong>Acme</strong></td></tr></tbody></table>';
    expect(sanitizeDocumentHtml(html)).toBe(html);
  });

  it("drops dangerous style values only", () => {
    const out = sanitizeDocumentHtml('<div style="width:expression(alert(1))">a</div><div style="background:url(javascript:x)">b</div><div style="@import x">c</div><div style="color:red">d</div>');
    expect(out).not.toMatch(/expression|url\(|@import/iu);
    expect(out).toContain('<div style="color:red">d</div>');
  });

  it("keeps data-image and https logos, rejects other img schemes", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    expect(sanitizeDocumentHtml(`<img src="${png}" alt="logo" width="80">`)).toContain(`src="${png}"`);
    expect(sanitizeDocumentHtml('<img src="https://e.com/l.png">')).toContain('src="https://e.com/l.png"');
    expect(sanitizeDocumentHtml('<img src="http://e.com/l.png">')).not.toContain("src=");
    expect(sanitizeDocumentHtml('<img src="data:text/html;base64,PHNjcmlwdD4=">')).not.toContain("src=");
    expect(sanitizeDocumentHtml('<img src="data:image/svg+xml;base64,PHN2Zz4=">')).not.toContain("src=");
  });

  it("allows http/https/mailto/tel links", () => {
    for (const h of ["https://a.com", "http://a.com", "mailto:a@b.c", "tel:+39123"]) {
      expect(sanitizeDocumentHtml(`<a href="${h}" target="_blank" title="t">x</a>`)).toContain(`href="${h}"`);
    }
    expect(sanitizeDocumentHtml('<a href="ftp://a.com">x</a>')).not.toContain("href");
  });
});

describe("sanitizeLocalizedHtml", () => {
  it("handles null, plain strings and every language in a map", () => {
    expect(sanitizeLocalizedHtml(null)).toBeNull();
    expect(sanitizeLocalizedHtml(undefined)).toBeUndefined();
    expect(sanitizeLocalizedHtml("<b>a</b><script>x</script>")).toBe("<b>a</b>");
    expect(sanitizeLocalizedHtml({ en: "<i>a</i><script>x</script>", it: '<p onclick="x">b</p>' })).toEqual({ en: "<i>a</i>", it: "<p>b</p>" });
  });
});
