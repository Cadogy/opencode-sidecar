// Session switching, reloads, Budget Guard, Stop and Retry where two things happen at once.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BudgetTracker, DEFAULT_BUDGETS } from "../src/core/budget";
import { runSteps, type TaskNotice } from "../src/core/currentTask";
import { SessionController, type ControllerDefaults } from "../src/core/sessionController";
import type { SessionSummary, UiEvent } from "../src/shared/model";
import { Transcript } from "../src/shared/transcript";
import { MemoryStore, MockClient } from "./mockClient";

const DIR = "/work/repo";
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const raw = (type: string, data: Record<string, unknown>) => ({ id: "evt", created: 1, type, data });
const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
const summary = (id: string, more: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  title: `Session ${id}`,
  created: 1,
  updated: 1,
  agent: null,
  modelKey: null,
  variant: null,
  outcome: null,
  cost: 0,
  ...more,
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

async function setup(defaults: Partial<ControllerDefaults> = {}, store = new MemoryStore()) {
  const client = new MockClient();
  const emitted: UiEvent[] = [];
  const notices: TaskNotice[] = [];
  const clock = { now: 1_000_000 };
  const c = new SessionController(
    client,
    store,
    {
      onEvents: (e) => emitted.push(...e),
      onTranscriptReset() {},
      onStateChanged() {},
      onTaskNotice: (n) => notices.push(n),
    },
    { info() {}, warn() {}, error() {} },
    () => ({ model: "", agent: "", ...defaults }),
    {
      debounceMs: 1,
      stopCheckMs: 1000,
      modelRetryMs: 1,
      deliveryWaitMs: 1,
      goalRetryMs: 1,
      now: () => clock.now,
    },
  );
  await c.setDirectory(DIR);
  return { client, store, c, emitted, notices, clock };
}

/** Gives the Build agent a `steps` limit, as OpenCode's config does. */
async function capAt(env: Awaited<ReturnType<typeof setup>>, steps: number) {
  env.client.agents = [{ id: "build", name: "Build", steps }];
  await env.c.refreshCatalog();
}

const start = (c: SessionController, id: string) =>
  c.handleRawEvent(raw("session.execution.started", { sessionID: id }));
const end = (c: SessionController, id: string, how = "succeeded") =>
  c.handleRawEvent(raw(`session.execution.${how}`, { sessionID: id }));
let stepSeq = 0;
function step(c: SessionController, id: string, n = 1, finish = "tool-calls") {
  for (let i = 0; i < n; i++) {
    const m = `m${++stepSeq}`;
    c.handleRawEvent(raw("session.step.started", { sessionID: id, assistantMessageID: m, agent: "build" }));
    c.handleRawEvent(raw("session.step.ended", { sessionID: id, assistantMessageID: m, tokens, finish }));
  }
}
const cost = (c: SessionController, id: string, usd: number) =>
  c.handleRawEvent(raw("session.usage.updated", { sessionID: id, cost: usd, tokens }));
const subagent = (c: SessionController, parentID: string, id = "ses_sub") => {
  c.handleRawEvent(raw("session.created", { sessionID: id, parentID, title: "Build it", agent: "general" }));
  start(c, id);
};
const texts = (c: SessionController, kind: string) =>
  c.transcript.items.flatMap((i) => (i.kind === kind && "text" in i ? [i.text] : []));
const prompts = (client: MockClient) =>
  client.callsTo("prompt").map((x) => [x.args[0], (x.args[1] as { text: string }).text]);
const interrupted = (client: MockClient) => client.callsTo("interrupt").map((x) => x.args[0]);

describe("turn footers after the view is reopened", () => {
  const turn = (t: Transcript, n: number) => {
    t.apply({ type: "user.message", id: `u${n}`, text: `p${n}`, attachments: [] });
    const used = { input: 1, output: n, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    t.apply({ type: "usage.step", tokens: used, modelKey: "m", cost: 0 });
    t.apply({ type: "session.idle", outcome: "interrupted" });
  };

  it("numbers the next turn after the restored ones", () => {
    const host = new Transcript();
    for (const n of [1, 2, 3]) turn(host, n);
    const view = new Transcript();
    view.reset(host.items);
    turn(host, 4);
    turn(view, 4);
    assert.deepEqual(
      view.items.map((i) => i.id),
      host.items.map((i) => i.id),
    );
    const first = view.get("meta:1");
    assert.equal(first?.kind === "turn-meta" && first.tokens, 1, "the first turn keeps its own figures");
  });

  it("a view opened mid-turn shows the whole turn's figures", async () => {
    const { c, emitted } = await setup();
    await c.send("go", []);
    start(c, "ses_1");
    step(c, "ses_1", 3);
    const view = new Transcript();
    view.reset(c.transcript.items);
    const from = emitted.length;
    step(c, "ses_1", 1, "stop");
    end(c, "ses_1");
    for (const ev of emitted.slice(from)) view.apply(ev);
    const metas = view.items.flatMap((i) => (i.kind === "turn-meta" ? [i.steps] : []));
    assert.deepEqual(metas, [4]);
  });
});

describe("the open session is read again while its agent works", () => {
  it("keeps the budget count and the run, with the steps missed meanwhile", async () => {
    const env = await setup({ budgetLevel: "small", continuePastAgentSteps: true });
    const { c, client } = env;
    await capAt(env, 15);
    await c.send("go", []);
    start(c, "ses_1");
    step(c, "ses_1", 12);
    client.active = new Set(["ses_1"]);
    // 14 steps are stored: two ended while the event stream was down.
    client.messages = [
      { type: "user", id: "msg_2", text: "go" },
      ...Array.from({ length: 14 }, (_, i) => ({ type: "assistant", id: `a${i}`, content: [], tokens })),
    ];
    await c.resync();
    assert.equal(c.budgetView().taskSteps, 14);
    step(c, "ses_1", 1, "stop");
    end(c, "ses_1");
    await tick();
    assert.equal(client.callsTo("prompt").length, 2, "still continued past the agent's own limit");
  });

  it("Load earlier messages does not start the count again", async () => {
    const { c, client } = await setup({ budgetLevel: "small" });
    client.sessions = [summary("A")];
    client.messages = Array.from({ length: 500 }, (_, i) => ({ type: "user", id: `u${i}`, text: "x" }));
    await c.openSession("A");
    start(c, "A");
    client.active = new Set(["A"]);
    step(c, "A", 10);
    await c.loadEarlier();
    assert.equal(c.budgetView().taskSteps, 10);
  });

  it("a budget stop that waits for an edit still happens", async () => {
    const { c, client } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    client.active = new Set(["ses_1"]);
    c.handleRawEvent(raw("session.tool.input.started", { sessionID: "ses_1", id: "e1", name: "edit" }));
    c.handleRawEvent(raw("session.tool.called", { sessionID: "ses_1", id: "e1", input: { path: "/x.ts" } }));
    cost(c, "ses_1", 0.2);
    await c.resync();
    assert.equal(client.callsTo("interrupt").length, 0);
    c.handleRawEvent(raw("session.tool.success", { sessionID: "ses_1", id: "e1", content: [] }));
    await tick();
    assert.deepEqual(interrupted(client), ["ses_1"]);
  });

  it("keeps the stopped card and Retry of the last turn", async () => {
    const { c, client } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    const id = c.transcript.items[0].id.slice("user:".length);
    client.messages = [
      { type: "user", id, text: "go" },
      { type: "idle", id: "i1", outcome: "interrupted" },
    ];
    start(c, "ses_1");
    step(c, "ses_1", 20);
    end(c, "ses_1", "interrupted");
    await c.resync();
    const card = c.transcript.items.find((i) => i.kind === "budget" && i.state === "stopped");
    assert.ok(card, "Continue once is still offered");
    assert.equal(c.taskView()?.status, "budget-stopped");

    const failed = await setup();
    await failed.c.send("go", []);
    failed.client.messages = [
      { type: "user", id: failed.c.transcript.items[0].id.slice("user:".length), text: "go" },
    ];
    start(failed.c, "ses_1");
    const error = { type: "provider.rate-limit", message: "slow down" };
    failed.c.handleRawEvent(raw("session.execution.failed", { sessionID: "ses_1", error }));
    await failed.c.resync();
    const shown = failed.c.transcript.items.find((i) => i.kind === "error");
    assert.ok(shown?.kind === "error" && shown.actions.includes("retry"));
    assert.equal(await failed.c.retry(), true);
  });

  it("reads the other sessions' state again after a reconnect", async () => {
    const { c, client } = await setup();
    client.sessions = [summary("A"), summary("B")];
    client.active = new Set(["B"]);
    await c.refreshSessions();
    await c.openSession("B");
    await c.openSession("A");
    client.active = new Set();
    await c.resync();
    assert.equal(c.stripView().find((t) => t.id === "B")?.status, "idle");
  });

  it("counts a stored run's steps from its last idle marker and user message", () => {
    const a = { type: "assistant", tokens };
    const user = { type: "user" };
    assert.deepEqual(runSteps([user, a, a, { type: "idle" }, user, a, user, a, { type: "assistant" }]), {
      steps: 2,
      sinceUser: 1,
    });
  });
});

describe("events that arrive while a session loads", () => {
  it("a run that ends meanwhile is over, in the open session and in one being opened", async () => {
    for (const reopen of [true, false]) {
      const { c, client } = await setup();
      client.sessions = [summary("A"), summary("B")];
      client.active = new Set(["A"]);
      await c.refreshSessions();
      await c.openSession(reopen ? "A" : "B");
      const g = gate();
      client.sessionGate = g.wait;
      const loading = c.openSession("A");
      await tick();
      end(c, "A");
      g.open();
      await loading;
      assert.equal(c.busy, false, reopen ? "reopened" : "opened");
    }
  });

  it("a queued message delivered meanwhile does not stay queued, and is shown once", async () => {
    const { c, client } = await setup();
    client.sessions = [summary("A")];
    client.active = new Set(["A"]);
    client.inbox = [{ id: "q1", text: "next one", attachments: [], delivery: "queue" }];
    await c.openSession("A");
    const g = gate();
    client.sessionGate = g.wait;
    const loading = c.resync();
    await tick();
    c.handleRawEvent(raw("session.inbox.delivered", { sessionID: "A", inboxID: "q1" }));
    g.open();
    await loading;
    assert.deepEqual(c.pending, []);
    assert.deepEqual(texts(c, "user"), ["next one"]);
  });

  it("drops an inbox item the stored messages already have", async () => {
    const { c, client } = await setup();
    client.sessions = [summary("A")];
    client.inbox = [{ id: "q1", text: "x", attachments: [], delivery: "queue" }];
    client.messages = [{ type: "user", id: "q1", text: "x" }];
    await c.openSession("A");
    assert.deepEqual(c.pending, []);
  });

  it("takes finished text, finished calls and requests; never the same call's changes twice", async () => {
    const { c, client } = await setup();
    client.sessions = [summary("A")];
    client.active = new Set(["A"]);
    const metadata = { files: [{ file: "a.ts", additions: 2, deletions: 0, status: "modified" }] };
    const done = { status: "completed", input: {}, content: [], metadata };
    client.messages = [
      { type: "user", id: "u1", text: "go" },
      { type: "assistant", id: "a1", content: [{ type: "tool", id: "t1", name: "edit", state: done }] },
    ];
    await c.openSession("A");
    const g = gate();
    client.sessionGate = g.wait;
    const loading = c.resync();
    await tick();
    c.handleRawEvent(raw("session.tool.success", { sessionID: "A", id: "t1", content: [], metadata }));
    c.handleRawEvent(raw("session.tool.input.started", { sessionID: "A", id: "t2", name: "read" }));
    c.handleRawEvent(raw("session.tool.success", { sessionID: "A", id: "t2", content: [] }));
    const text = { sessionID: "A", assistantMessageID: "a2", ordinal: 0, text: "All done" };
    c.handleRawEvent(raw("session.text.ended", text));
    g.open();
    await loading;
    assert.deepEqual(texts(c, "assistant"), ["All done"]);
    const read = c.transcript.get("tool:t2");
    assert.equal(read?.kind === "tool" && read.status, "completed");
    end(c, "A");
    const files = c.transcript.items.flatMap((i) => (i.kind === "turn-summary" ? i.files : []));
    assert.deepEqual(
      files.map((f) => [f.path, f.additions]),
      [["a.ts", 2]],
    );
  });
});

describe("switching while a prompt is on its way", () => {
  it("keeps the message, its task and its failure out of the session opened meanwhile", async () => {
    for (const fails of [false, true]) {
      const { c, client } = await setup();
      client.sessions = [summary("A"), summary("B")];
      client.active = new Set(["B"]);
      await c.openSession("A");
      const g = gate();
      const send = client.prompt.bind(client);
      client.prompt = async (id, input) => {
        await g.wait;
        if (fails) throw new Error("down");
        return send(id, input);
      };
      const sending = c.send("only for A", []);
      await tick();
      await c.openSession("B");
      g.open();
      assert.equal(await sending, !fails);
      assert.equal(c.current?.id, "B");
      assert.deepEqual(texts(c, "user"), []);
      assert.equal(c.taskView(), null);
      assert.equal(c.busy, true, "B still works");
      if (fails) assert.match(texts(c, "notice")[0], /session you left was not sent/);
      else assert.deepEqual(prompts(client), [["A", "only for A"]]);
    }
  });

  it("a new session created meanwhile stays in the background, and still gets the prompt", async () => {
    const { c, client, store } = await setup();
    client.sessions = [summary("B")];
    await c.refreshSessions();
    const g = gate();
    const create = client.createSession.bind(client);
    client.createSession = async (input) => {
      await g.wait;
      return create(input);
    };
    const sending = c.send("start something new", []);
    await tick();
    await c.openSession("B");
    g.open();
    assert.equal(await sending, true);
    assert.equal(c.current?.id, "B");
    assert.deepEqual(texts(c, "user"), []);
    assert.equal(store.get(`opencodeSidecar.session:${DIR}`), "B");
    assert.deepEqual(prompts(client), [["ses_1", "start something new"]]);
    assert.ok(c.stripView().some((t) => t.id === "ses_1"));
  });

  it("a session still loading does not open in another folder, nor report its failure there", async () => {
    const { c, client } = await setup();
    client.sessions = [summary("A")];
    await c.refreshSessions();
    const g = gate();
    client.sessionGate = g.wait;
    const loading = c.openSession("A");
    const missing = c.openSession("nope");
    await tick();
    client.sessions = [];
    await c.setDirectory("/other");
    client.sessions = [summary("A")];
    g.open();
    assert.deepEqual(await Promise.all([loading, missing]), [false, false]);
    assert.equal(c.current, null);
    assert.deepEqual(texts(c, "notice"), []);
  });
});

describe("slash commands and Retry", () => {
  it("continues a command's run past the agent's own limit, or says why it stopped", async () => {
    for (const on of [true, false]) {
      const env = await setup({ budgetLevel: "off", continuePastAgentSteps: on });
      await capAt(env, 3);
      await env.c.runCommand("review", "");
      start(env.c, "ses_1");
      step(env.c, "ses_1", 3, "stop");
      end(env.c, "ses_1");
      await tick();
      assert.equal(env.client.callsTo("prompt").length, on ? 1 : 0);
      assert.match(texts(env.c, "notice")[0], on ? /Continuing the task/ : /stopped at its limit of 3/);
    }
  });

  it("Retry sends the failed command again, not an earlier prompt", async () => {
    const { c, client } = await setup();
    await c.send("first prompt", []);
    start(c, "ses_1");
    end(c, "ses_1");
    await c.runCommand("review", "now");
    start(c, "ses_1");
    end(c, "ses_1", "failed");
    assert.equal(await c.retry(), true);
    assert.equal(client.callsTo("prompt").length, 1);
    assert.deepEqual(
      client.callsTo("runCommand").map((x) => x.args),
      [
        ["ses_1", "review", "now"],
        ["ses_1", "review", "now"],
      ],
    );
  });

  it("Retry sends what started the run: not a waiting or steered message, but a queued one that ran", async () => {
    const { c, client } = await setup();
    await c.send("build the parser", []);
    start(c, "ses_1");
    await c.send("use tabs", [], "steer");
    await c.send("then write docs", [], "queue");
    const queued = c.pending.find((p) => p.delivery === "queue")!.id;
    end(c, "ses_1", "failed");
    await c.retry();
    assert.equal(prompts(client).at(-1)?.[1], "build the parser");
    start(c, "ses_1");
    c.handleRawEvent(raw("session.inbox.delivered", { sessionID: "ses_1", inboxID: queued }));
    end(c, "ses_1", "failed");
    await c.retry();
    assert.equal(prompts(client).at(-1)?.[1], "then write docs");
  });
});

describe("Budget Guard at the end of a task", () => {
  it("does not say it stopped a task that just finished, by steps or by cost", async () => {
    const steps = await setup({ budgetLevel: "small" });
    await steps.c.send("go", []);
    start(steps.c, "ses_1");
    step(steps.c, "ses_1", 19);
    step(steps.c, "ses_1", 1, "stop");
    end(steps.c, "ses_1");
    const money = await setup({ budgetLevel: "small" });
    await money.c.send("go", []);
    start(money.c, "ses_1");
    step(money.c, "ses_1", 1);
    cost(money.c, "ses_1", 0.04);
    step(money.c, "ses_1", 1, "stop");
    cost(money.c, "ses_1", 0.12);
    end(money.c, "ses_1");
    for (const { c, client, notices } of [steps, money]) {
      await tick();
      assert.ok(!c.transcript.items.some((i) => i.kind === "budget" && i.state === "stopped"));
      assert.deepEqual(interrupted(client), []);
      assert.deepEqual(
        notices.map((n) => n.kind),
        ["completed"],
      );
    }
  });

  it("a step that follows after all is stopped as it starts", async () => {
    const { c, client } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    step(c, "ses_1", 20, "stop");
    c.handleRawEvent(raw("session.step.started", { sessionID: "ses_1", assistantMessageID: "late" }));
    await tick();
    assert.deepEqual(interrupted(client), ["ses_1"]);
  });

  it("at the agent's own limit: goes on below Budget Guard's, and offers to when both are reached", async () => {
    const both = await setup({ budgetLevel: "small", continuePastAgentSteps: true });
    await capAt(both, 20);
    await both.c.send("go", []);
    start(both.c, "ses_1");
    step(both.c, "ses_1", 19);
    step(both.c, "ses_1", 1, "stop");
    end(both.c, "ses_1");
    await tick();
    assert.equal(both.client.callsTo("prompt").length, 1, "not continued");
    assert.equal(both.c.taskView()?.status, "budget-stopped");
    const card = both.c.transcript.items.find((i) => i.kind === "budget" && i.state === "stopped");
    assert.ok(card, "and the user can continue it");
    assert.equal(await both.c.budgetContinueOnce(card.id), true);
  });

  it("does not continue a task the user stopped as its run ended", async () => {
    const env = await setup({ budgetLevel: "off", continuePastAgentSteps: true });
    await capAt(env, 3);
    await env.c.send("go", []);
    start(env.c, "ses_1");
    step(env.c, "ses_1", 3, "stop");
    const stopping = env.c.stop();
    end(env.c, "ses_1");
    await stopping;
    await tick();
    assert.equal(env.client.callsTo("prompt").length, 1);
  });

  it("names the limit with what Continue once added", async () => {
    const env = await setup({ budgetLevel: "small", continuePastAgentSteps: true });
    const { c } = env;
    await capAt(env, 25);
    await c.send("go", []);
    start(c, "ses_1");
    step(c, "ses_1", 20);
    end(c, "ses_1", "interrupted");
    const card = c.transcript.items.find((i) => i.kind === "budget" && i.state === "stopped")!;
    await capAt(env, 5);
    await c.budgetContinueOnce(card.id);
    start(c, "ses_1");
    step(c, "ses_1", 5, "stop");
    end(c, "ses_1");
    assert.ok(texts(c, "notice").some((t) => t.includes("25 of 40 steps")));
  });

  it("a Continue once or Increase that could not be sent can be tried again", async () => {
    const { c, client, store } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    step(c, "ses_1", 20);
    end(c, "ses_1", "interrupted");
    const card = c.transcript.items.find((i) => i.kind === "budget" && i.state === "stopped")!;
    const resolved = () => {
      const item = c.transcript.get(card.id);
      return item?.kind === "budget" ? item.resolved : undefined;
    };
    client.promptError = new Error("down");
    assert.equal(await c.budgetContinueOnce(card.id), false);
    assert.equal(await c.budgetIncrease(card.id), false);
    assert.equal(resolved(), null);
    assert.deepEqual([c.budgetView().allowance, c.budgetView().level], [1, "small"]);
    client.promptError = null;
    assert.equal(await c.budgetIncrease(card.id), true);
    assert.equal(resolved(), "increased");
    assert.equal(store.get(`opencodeSidecar.budget:${DIR}`), "medium");
    start(c, "ses_1");
    end(c, "ses_1");
    await c.send("something else", []);
    start(c, "ses_1");
    assert.equal(c.budgetView().taskSteps, 0, "a new task starts from zero");
  });
});

describe("Budget Guard and subagents", () => {
  it("counts their cost, not their steps, and stops them with the task", async () => {
    const { c, client } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    cost(c, "ses_1", 0.02);
    subagent(c, "ses_1");
    step(c, "ses_sub", 50);
    cost(c, "ses_sub", 0.05);
    assert.deepEqual(interrupted(client), []);
    assert.ok(Math.abs(c.budgetView().taskCost! - 0.07) < 1e-9);
    assert.equal(c.budgetView().taskSteps, 0);
    cost(c, "ses_sub", 0.09);
    await tick();
    assert.deepEqual(interrupted(client).sort(), ["ses_1", "ses_sub"]);
  });

  it("goes on counting while the agent waits for their report, as one task", async () => {
    const { c, client, notices } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    subagent(c, "ses_1");
    step(c, "ses_1", 2, "stop");
    end(c, "ses_1");
    cost(c, "ses_sub", 0.06);
    end(c, "ses_sub");
    start(c, "ses_1"); // woken by the report
    assert.equal(c.budgetView().taskSteps, 2);
    assert.ok(Math.abs(c.budgetView().taskCost! - 0.06) < 1e-9);
    subagent(c, "ses_1", "ses_two");
    end(c, "ses_1");
    cost(c, "ses_two", 0.05);
    await tick();
    assert.deepEqual(interrupted(client), ["ses_two"]);
    assert.ok(c.transcript.items.some((i) => i.kind === "budget" && i.state === "stopped"));
    const before = notices.length;
    end(c, "ses_two", "interrupted");
    assert.equal(c.taskView()?.status, "budget-stopped");
    assert.equal(notices.length, before, "a stopped task is not reported as completed");
  });

  it("a new prompt starts a new count, without what earlier subagents cost", async () => {
    const { c } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    subagent(c, "ses_1");
    cost(c, "ses_sub", 0.06);
    end(c, "ses_1");
    await c.send("another", []);
    start(c, "ses_1");
    assert.equal(c.budgetView().taskCost, 0);
  });

  it("waits for a subagent's edit before stopping", async () => {
    const { c, client } = await setup({ budgetLevel: "small" });
    await c.send("go", []);
    start(c, "ses_1");
    step(c, "ses_1");
    subagent(c, "ses_1");
    c.handleRawEvent(raw("session.tool.input.started", { sessionID: "ses_sub", id: "e1", name: "edit" }));
    c.handleRawEvent(
      raw("session.tool.called", { sessionID: "ses_sub", id: "e1", input: { path: `${DIR}/a.ts` } }),
    );
    cost(c, "ses_sub", 0.5);
    await tick();
    assert.deepEqual(interrupted(client), []);
    c.handleRawEvent(raw("session.tool.success", { sessionID: "ses_sub", id: "e1", content: [] }));
    await tick();
    assert.deepEqual(interrupted(client).sort(), ["ses_1", "ses_sub"]);
  });

  it("projects the next step from the agent's own steps", () => {
    const b = new BudgetTracker(() => ({ presets: DEFAULT_BUDGETS, warnAt: 0.8 }));
    b.setLevel("small");
    b.startTask(0);
    b.recordStep();
    b.recordCost(0.01);
    assert.equal(b.recordSubagentCost(0.06).kind, "none", "$0.07, and $0.08 after one more step");
  });
});

describe("titles, Stop and the stuck card", () => {
  it("shows a title the user gave as it is, also after a restart", async () => {
    const { c, client, store } = await setup();
    await c.send("Fix the login bug", []);
    for (const title of ["Create a title page", "Untitled", "long ".repeat(30).trim()]) {
      await c.renameSession(title);
      await c.refreshSessions();
      assert.equal(c.currentTitle(), title);
      assert.equal(c.displaySessions()[0].title, title);
    }
    const again = await setup({}, store);
    again.client.sessions = client.sessions;
    await again.c.refreshSessions();
    assert.equal(again.c.displaySessions()[0].title, "long ".repeat(30).trim());
    // Renamed elsewhere to a broken title: that one is not the user's choice here.
    again.client.sessions = [{ ...client.sessions[0], title: "Title only" }];
    again.client.firstTexts.set("ses_1", "Fix the login bug");
    await again.c.refreshSessions();
    again.c.displaySessions();
    await tick();
    assert.equal(again.c.displaySessions()[0].title, "Fix the login bug");
  });

  it("Stop right after sending waits until OpenCode has the prompt, then interrupts", async () => {
    const { c, client } = await setup();
    const g = gate();
    const send = client.prompt.bind(client);
    client.prompt = async (id, input) => {
      await g.wait;
      return send(id, input);
    };
    const sending = c.send("wrong one", []);
    await tick();
    const stopping = c.stop();
    await tick(40);
    assert.deepEqual(interrupted(client), [], "nothing to interrupt yet");
    assert.equal(c.stopping, true);
    g.open();
    await sending;
    await stopping;
    assert.deepEqual(interrupted(client), ["ses_1"]);
  });

  it("Stop ends quietly when that prompt could not be sent", async () => {
    const { c, client } = await setup();
    client.promptError = new Error("down");
    const sending = c.send("x", []);
    const stopping = c.stop();
    assert.equal(await sending, false);
    await stopping;
    assert.deepEqual([c.busy, c.stopping, interrupted(client).length], [false, false, 0]);
  });

  it("does not call the agent stuck while its subagent runs a quiet command", async () => {
    const { c, clock } = await setup();
    await c.send("go", []);
    start(c, "ses_1");
    c.handleRawEvent(raw("session.tool.input.started", { sessionID: "ses_1", id: "t1", name: "subagent" }));
    subagent(c, "ses_1");
    c.handleRawEvent(raw("session.tool.input.started", { sessionID: "ses_sub", id: "t2", name: "shell" }));
    clock.now += 10 * 60_000;
    c.checkStalls();
    assert.ok(!c.transcript.items.some((i) => i.kind === "stuck"));
    c.handleRawEvent(raw("session.tool.success", { sessionID: "ses_sub", id: "t2", content: [] }));
    clock.now += 10 * 60_000;
    c.checkStalls();
    assert.ok(
      c.transcript.items.some((i) => i.kind === "stuck"),
      "a real stall still shows",
    );
  });
});
