import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clipQuote, isPlanAgent, locateQuote, normalizeQuote, planFeedback } from "../src/shared/planReview";
import { Transcript } from "../src/shared/transcript";

describe("plan review (#4)", () => {
  it("knows which agents write plans", () => {
    assert.ok(isPlanAgent("plan"));
    assert.ok(isPlanAgent("Planner"));
    for (const a of ["build", "general", "", null, undefined]) assert.ok(!isPlanAgent(a), String(a));
  });

  it("collapses whitespace in quotes and clips long ones at both ends", () => {
    assert.equal(normalizeQuote("  Add a\n\n  migration\t step "), "Add a migration step");
    assert.equal(clipQuote("short"), "short");
    const long = "a".repeat(400) + "MIDDLE" + "b".repeat(400);
    const clipped = clipQuote(long, 100);
    assert.ok(clipped.length <= 101, String(clipped.length));
    assert.ok(clipped.startsWith("aaa") && clipped.endsWith("bbb") && clipped.includes(" … "));
    assert.ok(!clipped.includes("MIDDLE"));
  });

  it("quotes each passage above its note, adds the message box text, and asks for a revision only", () => {
    const text = planFeedback(
      [
        { quote: "Step 2: add a\nmigration", note: "Use the existing migration tool." },
        { quote: "Step 4", note: "  Skip this one.  " },
      ],
      "Also keep the API stable.",
    );
    assert.equal(
      text,
      [
        "I have comments on your plan:",
        "1. About this part:\n> Step 2: add a migration\n\nUse the existing migration tool.",
        "2. About this part:\n> Step 4\n\nSkip this one.",
        "More feedback:\nAlso keep the API stable.",
        "Please revise the plan to address these comments and show the updated plan. Keep the parts I did not comment on unless a change needs them updated. Do not start implementing yet.",
      ].join("\n\n"),
    );
    const one = planFeedback([{ quote: "", note: "Looks long." }]);
    assert.ok(one.startsWith("I have a comment on your plan:\n\nLooks long.\n\nPlease revise"));
  });

  it("finds a selection across paragraphs in the text it was made from, whitespace aside", () => {
    const text = "1. Add the table\n2. Backfill rows\n3. Switch reads";
    const at = locateQuote(text, "the table 2.\nBackfill");
    assert.ok(at);
    assert.equal(text.slice(at.start, at.end), "the table\n2. Backfill");
    // Rendered paragraphs have no space between their text nodes.
    const nodes = "Add the tableBackfill rows";
    const at2 = locateQuote(nodes, "table\n\nBackfill");
    assert.equal(nodes.slice(at2!.start, at2!.end), "tableBackfill");
    assert.equal(locateQuote(text, "not there"), null);
    assert.equal(locateQuote(text, "  \n "), null);
  });

  it("records the agent of the turn's last step on its footer", () => {
    const t = new Transcript();
    t.apply({ type: "user.message", id: "u1", text: "plan it", attachments: [] });
    t.apply({ type: "assistant.completed", partId: "a1", text: "1. Do X" });
    t.apply({ type: "usage.step", tokens: TOKENS, modelKey: "p/m", agent: "build" });
    t.apply({ type: "usage.step", tokens: TOKENS, modelKey: "p/m", agent: "plan" });
    t.apply({ type: "session.idle", outcome: "succeeded" });
    const meta = t.items.find((i) => i.kind === "turn-meta");
    assert.ok(meta?.kind === "turn-meta" && meta.agent === "plan");
    // A step without an agent leaves no field.
    const t2 = new Transcript();
    t2.apply({ type: "user.message", id: "u1", text: "x", attachments: [] });
    t2.apply({ type: "usage.step", tokens: TOKENS, modelKey: "p/m" });
    t2.apply({ type: "session.idle", outcome: "succeeded" });
    const meta2 = t2.items.find((i) => i.kind === "turn-meta");
    assert.ok(meta2?.kind === "turn-meta" && !("agent" in meta2));
  });
});

const TOKENS = { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
