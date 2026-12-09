import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileLinksContext, Markdown, transformMarkdownUrl, type FileLinks } from "../src/components/ui/Markdown.js";

describe("Markdown visual media URLs and inline image rendering", () => {
  it("preserves safe data:image base64 URIs while still blocking dangerous protocols", () => {
    const pngUri = "data:image/png;base64,iVBORw0KGgo=";
    const jpgUri = "data:image/jpeg;base64,/9j/4AAQ=";
    const webpUri = "data:image/webp;base64,UklGRh4=";

    assert.equal(transformMarkdownUrl(`  ${pngUri}  `), pngUri);
    assert.equal(transformMarkdownUrl(jpgUri), jpgUri);
    assert.equal(transformMarkdownUrl(webpUri), webpUri);
    assert.equal(transformMarkdownUrl("data:text/html;base64,PHNjcmlwdD4="), "");
    assert.equal(transformMarkdownUrl("javascript:alert(1)"), "");
    assert.equal(transformMarkdownUrl("/api/mesh/media/11111111-2222-3333-4444-555555555555.png"), "/api/mesh/media/11111111-2222-3333-4444-555555555555.png");
    assert.equal(transformMarkdownUrl("https://example.com/a.png"), "https://example.com/a.png");
  });

  it("renders /api/mesh/media, /api/attachments, and data:image URIs without workspace path mangling", () => {
    const meshUrl = "/api/mesh/media/11111111-2222-3333-4444-555555555555.png";
    const attUrl = "/api/attachments/sample.png";
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const md = [
      `![Generated image](${meshUrl})`,
      `![Attachment image](${attUrl})`,
      `![Inline image](${dataUrl})`,
      "![Repo image](docs/figure.png)",
    ].join("\n\n");

    const fileLinks: FileLinks = {
      resolve: () => null,
      open: () => undefined,
      imageUrl: (src) => `/workspace-resolved/${src}`,
    };

    const htmlWithWorkspace = renderToStaticMarkup(
      React.createElement(
        FileLinksContext.Provider,
        { value: fileLinks },
        React.createElement(Markdown, { text: md }),
      ),
    );
    assert.ok(htmlWithWorkspace.includes(`src="${meshUrl}"`), "expected mesh media src to stay intact");
    assert.ok(htmlWithWorkspace.includes(`src="${attUrl}"`), "expected attachment src to stay intact");
    assert.ok(htmlWithWorkspace.includes(`src="${dataUrl}"`), "expected data:image src to stay intact");
    assert.ok(htmlWithWorkspace.includes('src="/workspace-resolved/docs/figure.png"'), "expected relative workspace image to use imageUrl");

    const htmlStandalone = renderToStaticMarkup(React.createElement(Markdown, { text: `![Gen](${meshUrl})` }));
    assert.ok(htmlStandalone.includes(`src="${meshUrl}"`), "expected standalone Markdown to render mesh media image");
  });
});
