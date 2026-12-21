import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filePathOf, isSafeHref, parseInline, parseMarkdown } from "../src/webview/markdown";

describe("markdown parser", () => {
  it("parses fenced code with language and keeps content verbatim", () => {
    const b = parseMarkdown("Intro\n\n```php\n<?php echo '<b>'; ?>\n```\nAfter");
    assert.deepEqual(b[1], { t: "code", lang: "php", text: "<?php echo '<b>'; ?>", closed: true });
    assert.equal(b[2].t, "p");
  });

  it("treats an unclosed fence (still streaming) as code", () => {
    const b = parseMarkdown("```ts\nconst a = 1;");
    assert.deepEqual(b[0], { t: "code", lang: "ts", text: "const a = 1;", closed: false });
  });

  it("parses headings, lists, nested lists and quotes", () => {
    const b = parseMarkdown("## Title\n- one\n- two\n  - nested\n1. first\n2. second\n\n> quoted");
    assert.equal(b[0].t, "h");
    assert.ok(b[1].t === "list" && !b[1].ordered && b[1].items.length === 2);
    assert.ok(b[1].t === "list" && b[1].items[1].some((x) => x.t === "list"));
    assert.ok(b[2].t === "list" && b[2].ordered && b[2].items.length === 2);
    assert.equal(b[3].t, "quote");
  });

  it("parses GFM tables with alignment", () => {
    const b = parseMarkdown("| File | +/- |\n|:--|--:|\n| a.ts | `+3` |\n| b\\|c | 1 |");
    assert.ok(b[0].t === "table");
    if (b[0].t === "table") {
      assert.deepEqual(b[0].align, ["left", "right"]);
      assert.equal(b[0].rows.length, 2);
      assert.deepEqual(b[0].rows[1][0], [{ t: "text", v: "b|c" }]);
    }
  });

  it("parses inline formatting", () => {
    assert.deepEqual(parseInline("**bold** and *em* and `code` and ~~del~~"), [
      { t: "strong", c: [{ t: "text", v: "bold" }] },
      { t: "text", v: " and " },
      { t: "em", c: [{ t: "text", v: "em" }] },
      { t: "text", v: " and " },
      { t: "code", v: "code" },
      { t: "text", v: " and " },
      { t: "del", c: [{ t: "text", v: "del" }] },
    ]);
  });

  it("does not treat snake_case as emphasis", () => {
    assert.deepEqual(parseInline("use snake_case_name here"), [{ t: "text", v: "use snake_case_name here" }]);
  });

  it("parses links and autolinks, dropping unsafe schemes", () => {
    assert.deepEqual(parseInline("[docs](https://opencode.ai)"), [
      { t: "link", href: "https://opencode.ai", c: [{ t: "text", v: "docs" }] },
    ]);
    assert.deepEqual(parseInline("see https://example.com/x."), [
      { t: "text", v: "see " },
      { t: "link", href: "https://example.com/x", c: [{ t: "text", v: "https://example.com/x" }] },
      { t: "text", v: "." },
    ]);
    assert.deepEqual(parseInline("[click](javascript:alert(1))"), [{ t: "text", v: "click" }]);
    assert.equal(isSafeHref("data:text/html,x"), false);
    assert.equal(isSafeHref("//evil.example"), false);
    assert.equal(isSafeHref("src/app.ts:12"), true);
  });

  it("keeps raw HTML as text", () => {
    assert.deepEqual(parseInline("<script>alert(1)</script>"), [
      { t: "text", v: "<script>alert(1)</script>" },
    ]);
  });

  it("renders single newlines as line breaks", () => {
    assert.deepEqual(parseInline("a\nb"), [{ t: "text", v: "a" }, { t: "br" }, { t: "text", v: "b" }]);
  });

  it("keeps code in a list item whole: blank lines, tabs and lines less indented than the item", () => {
    const b = parseMarkdown(
      "1. Create:\n\n   ```python\n   def a():\n       pass\n\n\n   def b():\n       pass\n   ```\n\n2. Run\n3. Done",
    );
    assert.equal(b.length, 1);
    assert.ok(b[0].t === "list" && b[0].items.length === 3);
    if (b[0].t === "list")
      assert.deepEqual(b[0].items[0][1], {
        t: "code",
        lang: "python",
        text: "def a():\n    pass\n\n\ndef b():\n    pass",
        closed: true,
      });
    const flush = parseMarkdown("1. Create:\n   ```py\ndef a():\n    pass\n# end\n   ```\n2. Run");
    assert.ok(flush.length === 1 && flush[0].t === "list" && flush[0].items.length === 2);
    if (flush[0].t === "list")
      assert.deepEqual(flush[0].items[0][1], {
        t: "code",
        lang: "py",
        text: "def a():\n    pass\n# end",
        closed: true,
      });
    // While it streams, the code so far, blank lines included.
    const live = parseMarkdown("1. Create:\n   ```py\n   a = 1\n\n\n   b = 2");
    assert.ok(live.length === 1 && live[0].t === "list");
    if (live[0].t === "list")
      assert.deepEqual(live[0].items[0][1], {
        t: "code",
        lang: "py",
        text: "a = 1\n\n\nb = 2",
        closed: false,
      });
    // An unclosed fence does not swallow the next step.
    const cut = parseMarkdown("1. Create:\n   ```py\n   a = 1\n2. Run");
    assert.ok(cut[0].t === "list" && cut[0].items.length === 2);
  });

  it("reads tab-indented list content without losing characters", () => {
    const b = parseMarkdown("1. Install:\n\n\t```sh\n\tnpm install\n\t\tnested\n\t```\n2. Run");
    assert.ok(b.length === 1 && b[0].t === "list" && b[0].items.length === 2);
    if (b[0].t === "list")
      assert.deepEqual(b[0].items[0][1], {
        t: "code",
        lang: "sh",
        text: "npm install\n\tnested",
        closed: true,
      });
    const nested = parseMarkdown("- parent\n\t- child\n\t\t- grandchild");
    assert.ok(nested[0].t === "list");
    if (nested[0].t === "list") {
      const child = nested[0].items[0][1];
      assert.ok(child.t === "list" && child.items[0][1].t === "list");
    }
    // Tabs in code outside a list are the code's own.
    assert.deepEqual(parseMarkdown("```make\nall:\n\tgcc a.c\n```")[0], {
      t: "code",
      lang: "make",
      text: "all:\n\tgcc a.c",
      closed: true,
    });
  });

  it("keeps the # of C# in a heading, and drops closing marks", () => {
    const head = (s: string) => {
      const b = parseMarkdown(s)[0];
      return b.t === "h" ? b.c : null;
    };
    assert.deepEqual(head("## Using C#"), [{ t: "text", v: "Using C#" }]);
    assert.deepEqual(head("## Title ##"), [{ t: "text", v: "Title" }]);
  });

  it("does not make operators and names bold", () => {
    for (const s of ["x ** 2 + y ** 2", "MY__VAR__NAME", "a ~~ b ~~ c", "2 ** 3"])
      assert.deepEqual(parseInline(s), [{ t: "text", v: s }]);
    assert.deepEqual(parseInline("__init__ **a ** b**"), [
      { t: "strong", c: [{ t: "text", v: "init" }] },
      { t: "text", v: " " },
      { t: "strong", c: [{ t: "text", v: "a ** b" }] },
    ]);
  });

  it("links files whose names look like a scheme, and still refuses scripts", () => {
    assert.equal(filePathOf("main.ts:10"), "main.ts:10");
    assert.equal(filePathOf("main.ts:10:4"), "main.ts:10:4");
    assert.equal(filePathOf("C:/w/my%20app/a.ts:3"), "C:/w/my app/a.ts:3");
    assert.equal(filePathOf("C:\\w\\100%.ts"), "C:\\w\\100%.ts");
    for (const h of ["https://x.dev", "javascript:1", "10.0.0.5:4096", "src/a.ts"])
      assert.equal(filePathOf(h), null, h);
    assert.equal(isSafeHref("main.ts:10"), true);
    assert.equal(isSafeHref("C:/w/a.ts"), true);
    for (const h of ["java\tscript:alert(1)", "\u0001javascript:alert(1)", "/\t/evil.example", "\\\\evil\\x"])
      assert.equal(isSafeHref(h), false, h);
    assert.deepEqual(parseInline("[x](java\tscript:alert(1))"), [{ t: "text", v: "x" }]);
  });

  it("keeps paired parentheses in a bare address", () => {
    const url = (s: string) => parseInline(s).flatMap((n) => (n.t === "link" ? [n.href] : []));
    assert.deepEqual(url("https://en.wikipedia.org/wiki/Foo_(bar), then"), [
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
    assert.deepEqual(url("(see https://x.dev/a) and (https://x.dev/b.)"), [
      "https://x.dev/a",
      "https://x.dev/b",
    ]);
    assert.deepEqual(url("https://"), []);
  });

  it("reads <br> as a line break and task boxes as tasks", () => {
    const b = parseMarkdown("| a |\n|---|\n| x<br>y<br/>z |\n\n- [x] built\n- [ ] ship\n- plain");
    assert.ok(b[0].t === "table" && b[1].t === "list");
    if (b[0].t === "table")
      assert.deepEqual(
        b[0].rows[0][0].map((n) => n.t),
        ["text", "br", "text", "br", "text"],
      );
    if (b[1].t === "list") {
      assert.deepEqual(b[1].tasks, [true, false, null]);
      assert.deepEqual(b[1].items[0], [{ t: "p", c: [{ t: "text", v: "built" }] }]);
    }
  });
});
