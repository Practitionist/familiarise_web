/**
 * A product description is seller-written text shown to every visitor. The
 * renderer keeps bold, italics, headings, lists and http(s) links, and nothing
 * else reaches the page: no script, no event handler, no image, no other
 * link scheme. A description written before formatting existed reads the same.
 */
import { describe, expect, it } from "vitest";
import "../fixtures/text-encoding";
import { renderToStaticMarkup } from "react-dom/server";

import { ProductDescription } from "../../components/digital-products/ProductDescription";
import {
  applyDescriptionFormat,
  descriptionPlainText,
} from "../../lib/digital-products/description";
import { DIGITAL_PRODUCT_MANIFEST } from "../../components/offerings/editor/manifests";
import * as manifests from "../../components/offerings/editor/manifests";
import type { OfferingManifest } from "../../components/offerings/editor/manifest";

const ALLOWED_TAGS = new Set([
  "DIV",
  "P",
  "BR",
  "STRONG",
  "EM",
  "H2",
  "H3",
  "UL",
  "OL",
  "LI",
  "A",
]);
const ALLOWED_ATTRIBUTES: Record<string, string[]> = {
  A: ["href", "target", "rel", "class"],
  OL: ["start", "class"],
};
const FORBIDDEN_ELEMENTS = "script, img, iframe, style, svg, form, input";

function render(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderToStaticMarkup(
    <ProductDescription markdown={markdown} />,
  );
  return root;
}

/** Every element and attribute in the output, checked against the allow-list. */
function expectOnlyAllowedMarkup(root: HTMLElement) {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    expect(ALLOWED_TAGS.has(el.tagName)).toBe(true);
    const allowed = ALLOWED_ATTRIBUTES[el.tagName] ?? ["class"];
    for (const attribute of Array.from(el.attributes)) {
      expect(allowed).toContain(attribute.name);
    }
  }
  for (const link of Array.from(root.querySelectorAll("a"))) {
    expect(link.getAttribute("href")).toMatch(/^https?:\/\//);
  }
}

describe("ProductDescription", () => {
  it("renders bold, italics, headings, lists and links", () => {
    const root = render(
      [
        "## What is inside",
        "",
        "A **complete** workbook with *worked* answers.",
        "",
        "### Chapters",
        "",
        "- Arrays",
        "- Graphs",
        "",
        "1. Read",
        "2. Practise",
        "",
        "See [the syllabus](https://example.com/syllabus).",
      ].join("\n"),
    );
    expect(root.querySelector("h2")?.textContent).toBe("What is inside");
    expect(root.querySelector("h3")?.textContent).toBe("Chapters");
    expect(root.querySelector("strong")?.textContent).toBe("complete");
    expect(root.querySelector("em")?.textContent).toBe("worked");
    expect(
      Array.from(root.querySelectorAll("ul li")).map((li) => li.textContent),
    ).toEqual(["Arrays", "Graphs"]);
    expect(root.querySelectorAll("ol li")).toHaveLength(2);
    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/syllabus");
    expect(link?.getAttribute("rel")).toBe("nofollow noopener noreferrer ugc");
    expect(link?.getAttribute("target")).toBe("_blank");
    expectOnlyAllowedMarkup(root);
  });

  it("keeps the page's one h1: a top-level heading renders as h2", () => {
    const root = render("# Title\n\n#### Small");
    expect(root.querySelector("h1")).toBeNull();
    expect(root.querySelector("h2")?.textContent).toBe("Title");
    expect(root.querySelector("h3")?.textContent).toBe("Small");
    expectOnlyAllowedMarkup(root);
  });

  it("renders a plain description as it read before: same text, line breaks kept", () => {
    const plain =
      "A workbook for interview prep.\nCovers arrays and graphs.\n\nUpdated every month. Costs 5 * 3 hours of reading; see file_name_v2.";
    const root = render(plain);
    const paragraphs = Array.from(root.querySelectorAll("p"));
    expect(paragraphs.map((p) => p.textContent)).toEqual([
      "A workbook for interview prep.\nCovers arrays and graphs.",
      "Updated every month. Costs 5 * 3 hours of reading; see file_name_v2.",
    ]);
    for (const p of paragraphs) {
      expect(p.className).toContain("whitespace-pre-line");
    }
    expect(root.querySelectorAll("strong, em, a, ul, ol, h2, h3")).toHaveLength(
      0,
    );
  });

  it("keeps the line breaks of an HTML block and of a list item's continuation line", () => {
    const block = render("<div>\nFirst line\nSecond line\n</div>");
    const shown = block.querySelector(".whitespace-pre-line");
    expect(shown?.textContent).toBe("<div>\nFirst line\nSecond line\n</div>");
    expectOnlyAllowedMarkup(block);

    const list = render("- First line\n  Second line\n- **Bold**\n  *italic*");
    const items = Array.from(list.querySelectorAll("li"));
    expect(items.map((li) => li.textContent)).toEqual([
      "First line\nSecond line",
      "Bold\nitalic",
    ]);
    for (const li of items) {
      expect(li.className).toContain("whitespace-pre-line");
    }
    expectOnlyAllowedMarkup(list);
  });

  it("adds no blank line between the blocks of a list", () => {
    const root = render(
      "- Parent\n  more\n  - child\n- Next\n\n1. a\n\n   b\n2. c",
    );
    const blankTexts = Array.from(root.querySelectorAll("ul, ol, li"))
      .flatMap((el) => Array.from(el.childNodes))
      .filter(
        (node) => node.nodeType === Node.TEXT_NODE && !node.textContent?.trim(),
      );
    expect(blankTexts).toHaveLength(0);
    expect(root.querySelector("li")?.textContent).toBe("Parent\nmorechild");
  });

  it("shows HTML-looking text literally", () => {
    const root = render("Workshop materials include <draft> worksheets.");
    expect(root.querySelector("p")?.textContent).toBe(
      "Workshop materials include <draft> worksheets.",
    );
    expect(root.querySelectorAll("p *")).toHaveLength(0);
  });

  it("keeps a numbered list's starting number", () => {
    const root = render("4. Fourth\n5. Fifth\n6. Sixth");
    expect(root.querySelector("ol")?.getAttribute("start")).toBe("4");
    expect(
      Array.from(root.querySelectorAll("ol li")).map((li) => li.textContent),
    ).toEqual(["Fourth", "Fifth", "Sixth"]);
    expectOnlyAllowedMarkup(root);
  });

  it.each([
    ["a script block", "<script>alert(1)</script>\n\nSafe text"],
    ["an inline script", "Hello <script>alert(1)</script> world"],
    ["an image with a handler", '<img src="x" onerror="alert(1)">'],
    ["a Markdown image", "![logo](https://example.com/logo.png)"],
    [
      "a raw link with a handler",
      '<a href="https://a.example" onclick="x()">go</a>',
    ],
    ["an iframe", '<iframe src="https://evil.example"></iframe>'],
    ["a style block", "<style>body{display:none}</style>"],
    ["an svg handler", '<svg onload="alert(1)"><circle /></svg>'],
    ["a form", '<form action="https://evil.example"><input name="q"></form>'],
  ])("makes no element or attribute from %s", (_name, markdown) => {
    const root = render(markdown);
    expectOnlyAllowedMarkup(root);
    expect(root.querySelectorAll(FORBIDDEN_ELEMENTS)).toHaveLength(0);
    expect(root.querySelector("a")).toBeNull();
  });

  it("shows a raw script link and a raw image handler as text, never as markup", () => {
    const root = render(
      '<a href="javascript:alert(1)">x</a>\n\nSee <img src=x onerror=alert(1)> here.',
    );
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("[href], [onerror], [src]")).toBeNull();
    expect(root.textContent).toContain("<img src=x onerror=alert(1)>");
    expectOnlyAllowedMarkup(root);
  });

  it.each([
    ["javascript:", "[click](javascript:alert(1))"],
    ["JavaScript: in mixed case", "[click](JaVaScRiPt:alert(1))"],
    ["an autolink with a script scheme", "<javascript:alert(1)>"],
    ["data:", "[click](data:text/html;base64,PHNjcmlwdD4=)"],
    ["vbscript:", "[click](vbscript:msgbox(1))"],
    ["a protocol-relative address", "[click](//evil.example/x)"],
    ["a relative address", "[click](/dashboard/settings)"],
    ["mailto:", "[click](mailto:someone@example.com)"],
    ["a reference definition", "[click]\n\n[click]: javascript:alert(1)"],
    ["JAVASCRIPT: in capitals", "[click](JAVASCRIPT:alert(1))"],
    ["an autolink with JAVASCRIPT:", "<JAVASCRIPT:alert(1)>"],
    ["DATA: in capitals", "[click](DATA:text/html;base64,PHNjcmlwdD4=)"],
    ["VBSCRIPT: in capitals", "[click](VBSCRIPT:msgbox(1))"],
    ["MAILTO: in capitals", "[click](MAILTO:someone@example.com)"],
    ["FTP:// in capitals", "[click](FTP://example.com/file)"],
    ["HTTPS: without slashes", "[click](HTTPS:evil.example)"],
  ])("leaves no link for %s", (_name, markdown) => {
    const root = render(markdown);
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("[href]")).toBeNull();
    expectOnlyAllowedMarkup(root);
  });

  it.each([
    ["[Guide](HTTPS://example.com/guide)", "https://example.com/guide"],
    ["[Guide](Http://example.com/Guide)", "http://example.com/Guide"],
    ["<HTTPS://example.com/guide>", "https://example.com/guide"],
  ])(
    "keeps an http(s) link whatever the scheme's letter case: %s",
    (markdown, href) => {
      const root = render(markdown);
      expect(root.querySelector("a")?.getAttribute("href")).toBe(href);
      expectOnlyAllowedMarkup(root);
    },
  );

  it("keeps the text of a link it refuses", () => {
    expect(render("[click here](javascript:alert(1))").textContent).toBe(
      "click here",
    );
  });
});

describe("descriptionPlainText", () => {
  it("strips the formatting for a meta description", () => {
    expect(
      descriptionPlainText(
        "## What is inside\n\nA **complete** workbook with *worked* answers.\n\n- Arrays\n- Graphs\n\n1. Read\n\nSee [the syllabus](https://example.com/s) and ![a chart](https://example.com/c.png).",
      ),
    ).toBe(
      "What is inside A complete workbook with worked answers. Arrays Graphs Read See the syllabus and a chart.",
    );
  });

  it("leaves a plain description and a name with underscores alone", () => {
    expect(descriptionPlainText("Notes for file_name_v2,\n5 * 3 pages.")).toBe(
      "Notes for file_name_v2, 5 * 3 pages.",
    );
  });

  it("keeps two arithmetic asterisks, which are not emphasis", () => {
    expect(descriptionPlainText("5 * 3 pages and 4 * 2 rooms")).toBe(
      "5 * 3 pages and 4 * 2 rooms",
    );
    expect(descriptionPlainText("2 ** 3 and 4 ** 2, *worked* **bold**")).toBe(
      "2 ** 3 and 4 ** 2, worked bold",
    );
  });

  it("keeps HTML-looking text, which the meta tag escapes", () => {
    expect(
      descriptionPlainText("Workshop materials include <draft> worksheets."),
    ).toBe("Workshop materials include <draft> worksheets.");
  });
});

describe("applyDescriptionFormat", () => {
  it("wraps the selection in bold and keeps it selected", () => {
    expect(applyDescriptionFormat("a fast read", 2, 6, "bold")).toEqual({
      value: "a **fast** read",
      selectionStart: 4,
      selectionEnd: 8,
    });
  });

  it.each([
    ["bold", "a **fast** read"],
    ["italic", "a *fast* read"],
  ] as const)(
    "puts %s markers inside the spaces at the selection's edges",
    (format, expected) => {
      const edit = applyDescriptionFormat("a fast read", 1, 7, format);
      expect(edit.value).toBe(expected);
      expect(edit.value.slice(edit.selectionStart, edit.selectionEnd)).toBe(
        "fast",
      );
      expect(render(edit.value).querySelector("strong, em")?.textContent).toBe(
        "fast",
      );
    },
  );

  it("still makes a working pair when only spaces are selected", () => {
    const edit = applyDescriptionFormat("a  b", 1, 3, "bold");
    expect(edit.value).toBe("a  **bold text**b");
    expect(edit.value.slice(edit.selectionStart, edit.selectionEnd)).toBe(
      "bold text",
    );
    expect(render(edit.value).querySelector("strong")?.textContent).toBe(
      "bold text",
    );
  });

  it("inserts placeholder text when nothing is selected", () => {
    expect(applyDescriptionFormat("", 0, 0, "italic")).toEqual({
      value: "*italic text*",
      selectionStart: 1,
      selectionEnd: 12,
    });
  });

  it("turns the current line into a heading, replacing a list marker", () => {
    expect(
      applyDescriptionFormat("intro\n- Chapters\nend", 9, 9, "heading"),
    ).toEqual({
      value: "intro\n## Chapters\nend",
      selectionStart: 6,
      selectionEnd: 17,
    });
  });

  it("turns every selected line into a list item", () => {
    expect(
      applyDescriptionFormat("Arrays\nGraphs\nTrees", 2, 9, "list").value,
    ).toBe("- Arrays\n- Graphs\nTrees");
  });

  it.each([
    ["list", "- Arrays\nGraphs"],
    ["heading", "## Arrays\nGraphs"],
  ] as const)(
    "leaves the next line alone when the selection ends at its start (%s)",
    (format, expected) => {
      expect(applyDescriptionFormat("Arrays\nGraphs", 0, 7, format).value).toBe(
        expected,
      );
    },
  );

  it("makes a link from the selection and selects the address", () => {
    const edit = applyDescriptionFormat("see the syllabus", 4, 16, "link");
    expect(edit.value).toBe("see [the syllabus](https://)");
    expect(edit.value.slice(edit.selectionStart, edit.selectionEnd)).toBe(
      "https://",
    );
  });
});

describe("the description field in the editor", () => {
  it("is a formatted field for a digital product", () => {
    const field = DIGITAL_PRODUCT_MANIFEST.sections
      .flatMap((section) => section.fields)
      .find((f) => f.name === "description");
    expect(field?.kind).toBe("markdown");
  });

  it("stays a plain text box for every plan type", () => {
    const plans = Object.values(manifests).filter(
      (value): value is OfferingManifest =>
        typeof value === "object" &&
        value !== null &&
        "sections" in value &&
        "type" in value &&
        value.type !== "digital-product",
    );
    expect(plans.length).toBeGreaterThanOrEqual(4);
    for (const plan of plans) {
      const kinds = plan.sections
        .flatMap((section) => section.fields)
        .map((f) => f.kind);
      expect(kinds).not.toContain("markdown");
    }
  });
});
