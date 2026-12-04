import { describe, expect, it } from "vitest";
import { probeImage, candidates, manifestUrls, isInertSvg, pinLightScheme } from "../engine/src/logos.ts";

/** A minimal but structurally valid PNG header: signature + IHDR dimensions. */
function png(width: number, height: number, signature?: Buffer): Buffer {
  const buf = Buffer.alloc(32);
  (signature ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).copy(buf, 0);
  buf.write("IHDR", 12, "latin1");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

// comcast.com serves a favicon with the \r stripped out of the 8-byte
// signature. Matching on only the leading \x89PNG accepted it, then read the
// dimensions one byte off and reported a 46080px-square icon — which sailed
// through the size and aspect gates and got written to site/public/logos as a
// file no decoder can open.
describe("probeImage", () => {
  it("reads dimensions from a well-formed PNG", () => {
    expect(probeImage(png(180, 180))).toEqual({ ext: "png", width: 180, height: 180 });
  });

  it("rejects a PNG whose signature has been mangled in transfer", () => {
    const mangled = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x1a, 0x0a, 0x00]);
    expect(probeImage(png(180, 180, mangled))).toBeNull();
  });

  // An SVG's proportions decide whether it belongs in a square slot; its
  // viewBox numbers do not, since it renders crisply at any size.
  it("reports an SVG's true proportions rather than a fixed size", () => {
    const wordmark = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 283 110"></svg>');
    expect(probeImage(wordmark)).toEqual({ ext: "svg", width: 283, height: 110 });
  });

  // handshake.ai's inline data: URI arrived as `<svg xmlns=&` and was stored.
  it("rejects SVG markup that was cut off before its closing tag", () => {
    expect(probeImage(Buffer.from("<svg xmlns=&"))).toBeNull();
    expect(probeImage(Buffer.from('<svg viewBox="0 0 64 64"><path d="M0 0h64v64H0z"/>'))).toBeNull();
    expect(probeImage(Buffer.from('<svg viewBox="0 0 64 64"><path d="M0 0"/></svg>\n'))).toEqual({
      ext: "svg",
      width: 64,
      height: 64,
    });
  });
});

describe("SVG logos carry no active content", () => {
  // Logos are served from our own origin. Inert inside <img>, but opened
  // directly an SVG runs its script as frontierroles.com.
  const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${body}</svg>`;

  it.each([
    ["a script element", '<script>alert(1)</script>'],
    ["a namespaced script", '<svg:script>alert(1)</svg:script>'],
    ["an event handler", '<rect width="64" height="64" onload="alert(1)"/>'],
    ["a javascript: link", '<a href="javascript:alert(1)"><rect/></a>'],
    ["a foreignObject", '<foreignObject><iframe src="https://evil.example"/></foreignObject>'],
    ["an embedded HTML document", '<image href="data:text/html;base64,PHNjcmlwdD4="/>'],
  ])("refuses %s", (_label, body) => {
    expect(isInertSvg(svg(body))).toBe(false);
    expect(probeImage(Buffer.from(svg(body)))).toBeNull();
  });

  it("accepts plain shapes and an embedded raster image", () => {
    // sieve.svg is a PNG wrapped in an SVG; that is fine.
    const ok = svg('<path d="M0 0h64v64H0z" fill="#000"/><image href="data:image/png;base64,iVBORw0KGgo="/>');
    expect(isInertSvg(ok)).toBe(true);
    expect(probeImage(Buffer.from(ok))).toEqual({ ext: "svg", width: 64, height: 64 });
  });
});

describe("candidates", () => {
  const base = new URL("https://example.com/");

  // Unquoted attribute values are legal HTML and minifiers emit them.
  // deepmind.google declares its only icon that way, and a quotes-only href
  // pattern read it as absent.
  it("finds icons declared with unquoted attributes", () => {
    const html = "<link href=https://cdn.example.com/icon.png rel=apple-touch-icon>";
    expect(candidates(html, base)).toContain("https://cdn.example.com/icon.png");
  });

  // sourcegraph.com inlines its 128px PNG and declares nothing else. The URI has
  // to survive intact — running it through new URL() re-encodes the payload.
  it("passes a data: URI through verbatim for the decoder", () => {
    const uri = "data:image/png;base64,iVBORw0KGgo=";
    const found = candidates(`<link rel="icon" href="${uri}">`, base);
    expect(found).toContain(uri);
  });

  // handshake.ai's only icon is a percent-encoded SVG whose markup quotes its
  // own attributes with apostrophes. Closing the href at any quote cut it to
  // `data:image/svg+xml,%3Csvg xmlns=` and stored a 12-byte broken logo.
  it("keeps apostrophes inside a double-quoted href", () => {
    const uri = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3C/svg%3E";
    expect(candidates(`<link rel="icon" href="${uri}">`, base)).toContain(uri);
  });

  // Server-rendered markup entity-encodes attribute values: handshake.ai's
  // inline SVG arrives with its quotes as &#x27;, and query strings carry &amp;.
  it("decodes character references in attribute values", () => {
    const html =
      '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=&#x27;http://www.w3.org/2000/svg&#x27;%3E%3C/svg%3E">' +
      '<link rel="apple-touch-icon" href="/icon.png?v=2&amp;s=180">';
    const found = candidates(html, base);
    expect(found).toContain("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E");
    expect(found).toContain("https://example.com/icon.png?v=2&s=180");
  });

  // A Windows tile is a white silhouette meant to sit on browserconfig.xml's
  // accent colour, so on the site's light plate it renders as an empty box.
  it("never guesses at the Windows tile", () => {
    expect(candidates("", base).join(" ")).not.toContain("mstile");
  });

  it("prefers an apple-touch-icon over a bare .ico", () => {
    const html =
      '<link rel="shortcut icon" href="/favicon.ico">' +
      '<link rel="apple-touch-icon" sizes="180x180" href="/touch.png">';
    const found = candidates(html, base);
    expect(found.indexOf("https://example.com/touch.png")).toBeLessThan(
      found.indexOf("https://example.com/favicon.ico"),
    );
  });
});

// Kept out of candidates() so that stays a pure, offline function: reading a
// manifest costs a request, and it is only ever worth making once everything
// the page declares directly has failed.
describe("manifestUrls", () => {
  const base = new URL("https://example.com/");

  it("puts the page's own declaration ahead of the conventional names", () => {
    const found = manifestUrls('<link rel="manifest" href="/assets/app.webmanifest">', base);
    expect(found[0]).toBe("https://example.com/assets/app.webmanifest");
    expect(found).toContain("https://example.com/site.webmanifest");
  });

  it("falls back to the conventional names when none is declared", () => {
    expect(manifestUrls("", base)).toEqual([
      "https://example.com/site.webmanifest",
      "https://example.com/manifest.json",
    ]);
  });
});

/**
 * Icon hrefs are parsed out of a third party's homepage, so they are untrusted
 * URLs the engine is about to fetch. Whatever comes back is decoded and, if it
 * probes as an image, published — which makes an internal address both a
 * request we would never want to make and a way to leak what answered.
 */
describe("candidates SSRF guard", () => {
  const base = new URL("https://example.com/");
  const link = (href: string) => `<link rel="icon" href="${href}">`;

  it("drops icon hrefs aimed at loopback or a private range", () => {
    for (const href of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1/favicon.png",
      "http://localhost:8080/favicon.png",
      "http://10.0.0.5/icon.png",
      "http://192.168.1.1/icon.png",
      "http://172.16.4.9/icon.png",
      "http://[::1]/icon.png",
    ]) {
      expect(candidates(link(href), base)).not.toContain(href);
    }
  });

  it("still accepts an ordinary CDN-hosted icon", () => {
    const href = "https://cdn.example.net/assets/apple-touch-icon.png";
    expect(candidates(link(href), base)).toContain(href);
  });

  it("still accepts a relative href on the company's own host", () => {
    expect(candidates(link("/favicon.svg"), base)).toContain("https://example.com/favicon.svg");
  });
});

// Every logo belongs on a light ground, including where our CSS can't reach
// (Google's copy, OG cards), so a mark that turns white in dark mode vanishes.
describe("pinLightScheme", () => {
  it("switches off dark-scheme rules and pins light-scheme ones on", () => {
    const svg =
      "<svg><style>path{fill:#000}@media (prefers-color-scheme: dark){path{fill:#fff}}" +
      "@media (prefers-color-scheme:light){circle{fill:red}}</style></svg>";
    const out = pinLightScheme(Buffer.from(svg)).toString("utf8");
    expect(out).toContain("@media not all{path{fill:#fff}}");
    expect(out).toContain("@media all{circle{fill:red}}");
    expect(out).not.toMatch(/prefers-color-scheme/);
  });

  it("returns an SVG without scheme rules untouched", () => {
    const buf = Buffer.from('<svg viewBox="0 0 8 8"><path d="M0 0"/></svg>');
    expect(pinLightScheme(buf)).toBe(buf);
  });
});
