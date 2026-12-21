// Fixes from the host audit: long sessions' review, `!command` waits, whose change a file is,
// Auto's block list, finding a moved server, BOMs and line endings in the review, agent and
// instruction files that are not UTF-8, secrets in commit prompts, and what goes back to the
// message box. The VS Code side runs against a small stand-in for the `vscode` module.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import Module from "node:module";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type * as vscode from "vscode";
import { draftFromFile, updateAgentFile, utf8Text } from "../src/core/agentFile";
import { scanAgentFiles } from "../src/core/agents";
import { diffForPrompt } from "../src/core/commitMessage";
import {
  changedEol,
  deleteQuestion,
  fileHunks,
  keptPatch,
  placeHunks,
  recordedStepFiles,
  toLines,
  undoAllQuestion,
  undoEdit,
} from "../src/core/review";
import { SessionController } from "../src/core/sessionController";
import type { ReviewSource } from "../src/host/review";
import { HttpOpenCodeClient, REDISCOVER_AFTER, type EventHandlers } from "../src/opencode/client";
import {
  classifyRules,
  DESTRUCTIVE_COMMANDS,
  evaluate,
  presetRules,
  type PermissionRule,
} from "../src/shared/approval";
import type { FileChange, UiEvent } from "../src/shared/model";
import type { HostMessage } from "../src/shared/protocol";
import { MemoryStore, MockClient } from "./mockClient";

const DIR = "/work/repo";
const silent = { info() {}, warn() {}, error() {} };
const raw = (type: string, data: Record<string, unknown>) => ({ id: "evt", created: 1, type, data });
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ok(), "timed out");
};

function setup() {
  const client = new MockClient();
  const events: UiEvent[] = [];
  const c = new SessionController(
    client,
    new MemoryStore(),
    { onEvents: (e) => events.push(...e), onTranscriptReset() {}, onStateChanged() {} },
    silent,
    () => ({ model: "", agent: "" }),
    { debounceMs: 1, stopCheckMs: 20, modelRetryMs: 1 },
  );
  return { client, c, events };
}

const summary = (id: string, title = id) => ({
  id,
  title,
  created: 1,
  updated: 1,
  agent: null,
  modelKey: null,
  variant: null,
  outcome: null,
  cost: null,
});
const user = (id: string) => ({ id, type: "user", text: id, time: { created: 1 } });
const step = (id: string, files?: string[]) => ({
  id,
  type: "assistant",
  time: { created: 1, completed: 2 },
  content: [{ type: "text", text: id }],
  ...(files ? { snapshot: { start: "a", end: "b", files } } : {}),
});
const change = (file: string, status: "added" | "deleted" | "modified" = "modified") => ({
  file,
  patch: "",
  additions: 1,
  deletions: 0,
  status,
});

async function opened(messages: unknown[]) {
  const env = setup();
  await env.c.setDirectory(DIR);
  env.client.sessions = [summary("ses_1")];
  env.client.messages = messages;
  await env.c.openSession("ses_1");
  await env.c.refreshChanges();
  return env;
}

describe("the review of a long session", () => {
  const lastRange = (client: MockClient) => client.callsTo("sessionDiff").at(-1)?.args[1];

  it("starts at the session's first prompt, not the first one loaded", async () => {
    const { client, c } = await opened(
      Array.from({ length: 300 }, (_, i) => [user(`u${i}`), step(`a${i}`)]).flat(),
    );
    assert.deepEqual(lastRange(client), { from: "u0", to: "u299", full: true });
    assert.equal(c.changesPartial, false);
  });

  it("asks for both ends when one task's steps fill what is loaded", async () => {
    const { client } = await opened([
      user("u0"),
      user("u1"),
      ...Array.from({ length: 500 }, (_, i) => step(`a${i}`)),
    ]);
    assert.deepEqual(lastRange(client), { from: "u0", to: "u1", full: true });
  });

  it("says the changes are partial when the first prompt cannot be found", async () => {
    const env = setup();
    env.client.edgeUserMessage = async () => {
      throw new Error("offline");
    };
    await env.c.setDirectory(DIR);
    env.client.sessions = [summary("ses_1")];
    env.client.messages = Array.from({ length: 300 }, (_, i) => [user(`u${i}`), step(`a${i}`)]).flat();
    await env.c.openSession("ses_1");
    await env.c.refreshChanges();
    assert.equal(env.c.changesPartial, true);
  });

  it("asks OpenCode for the first or last user message only", async () => {
    const urls: string[] = [];
    const client = new HttpOpenCodeClient({ url: "http://127.0.0.1:1" }, (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ data: [step("a"), user("u9")] }));
    }) as unknown as typeof fetch);
    assert.equal(await client.edgeUserMessage("ses_1", "last"), "u9");
    assert.match(urls[0], /order=desc/);
    assert.match(urls[0], /type=user/);
  });
});

describe("files changed outside the agent's steps", () => {
  it("tells them from the files the steps recorded, whatever the slashes and case", async () => {
    const env = await opened([user("u0"), step("a0", ["src\\Agent.ts"]), user("u1"), step("a1", [])]);
    env.client.diff = [change("src/agent.ts"), change("mine.txt", "added")];
    await env.c.refreshChanges();
    assert.deepEqual([...env.c.outsideChanges], ["mine.txt"]);
  });

  it("says nothing when no step recorded a snapshot", async () => {
    const env = await opened([user("u0"), step("a0")]);
    env.client.diff = [change("mine.txt", "added")];
    await env.c.refreshChanges();
    assert.equal(env.c.outsideChanges.size, 0);
    assert.equal(recordedStepFiles([step("a0")]), null);
  });

  it("counts a subagent's steps and the edits tools report", async () => {
    const env = await opened([user("u0"), step("a0", [])]);
    env.client.messagesBySession.set("ses_child", [user("c0"), step("c1", ["child.ts"])]);
    env.c.handleRawEvent(raw("session.created", { sessionID: "ses_child", parentID: "ses_1", title: "x" }));
    env.c.handleRawEvent(
      raw("session.tool.input.started", {
        sessionID: "ses_1",
        assistantMessageID: "m",
        id: "e1",
        name: "edit",
      }),
    );
    env.c.handleRawEvent(
      raw("session.tool.success", {
        sessionID: "ses_1",
        assistantMessageID: "m",
        id: "e1",
        content: [],
        metadata: { files: [{ file: "/work/repo/now.ts", additions: 1, deletions: 0, status: "modified" }] },
      }),
    );
    env.client.diff = [change("child.ts"), change("now.ts"), change("mine.txt")];
    await env.c.refreshChanges();
    assert.deepEqual([...env.c.outsideChanges], ["mine.txt"]);
  });

  it("reads only the newest messages once it knows the older ones", async () => {
    const env = await opened(
      Array.from({ length: 200 }, (_, i) => [user(`u${i}`), step(`a${i}`, [`f${i}`])]).flat(),
    );
    const limits: number[] = [];
    const list = env.client.listHistory.bind(env.client);
    env.client.listHistory = (id, max) => (limits.push(max), list(id, max));
    env.client.diff = [change("f0"), change("mine.txt")];
    await env.c.refreshChanges();
    await env.c.refreshChanges();
    assert.deepEqual(limits, [100, 2000, 100]);
    assert.deepEqual([...env.c.outsideChanges], ["mine.txt"]);
  });

  it("words the questions truthfully", () => {
    const q = undoAllQuestion({ changes: 3, files: 2, created: 1, outside: 1 });
    assert.match(q, /^Undo all 3 agent changes left in 2 files\? 1 file the agent created is deleted\./);
    assert.match(q, /1 file changed outside the agent's steps, by you or a command, is left as it is\./);
    assert.doesNotMatch(undoAllQuestion({ changes: 1, files: 1, created: 0, outside: 0 }), /outside|deleted/);
    assert.doesNotMatch(deleteQuestion("a", { outside: true, edited: true }), /The agent created it/);
    assert.match(deleteQuestion("a", { outside: false, edited: true }), /You changed it since/);
  });
});

describe("!command", () => {
  it("waits as long as the command runs", async () => {
    const signals: unknown[] = [];
    const client = new HttpOpenCodeClient({ url: "http://127.0.0.1:1" }, (async (
      _url: string,
      init: RequestInit,
    ) => {
      signals.push(init.signal);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch);
    await client.runShell("ses_1", "npm test");
    await client.compact("ses_1");
    assert.equal(signals[0], undefined, "no time limit");
    assert.ok(signals[1], "other calls keep theirs");
  });

  it("says when it did not run, and shows no error for one that had started", async () => {
    const { c, client, events } = setup();
    await c.setDirectory(DIR);
    await c.send("hi", []);
    c.busy = true;
    assert.equal(await c.runShell("ls"), false, "refused while the agent works");
    c.busy = false;
    assert.equal(await c.runShell("ls"), true);
    client.runShell = async () => {
      throw new TypeError("fetch failed");
    };
    assert.equal(await c.runShell("ls"), false);
    const errors = () => events.filter((e) => e.type === "notice" && e.level === "error").length;
    const seen = errors();
    assert.ok(seen > 0);
    client.runShell = async () => {
      c.handleRawEvent(
        raw("session.shell.started", { sessionID: "ses_1", shell: { id: "sh1", command: "npm test" } }),
      );
      throw new DOMException("timed out", "TimeoutError");
    };
    assert.equal(await c.runShell("npm test"), true);
    assert.equal(errors(), seen);
  });
});

describe("Auto's blocked commands", () => {
  const BUILD: PermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }];
  const auto = presetRules("auto", BUILD);
  const decide = (c: string) => evaluate([...BUILD, ...auto], "shell", c);

  it("covers the common spellings", () => {
    for (const c of [
      "rm -r -f x",
      "rm -f -r x",
      "rm -rfv x",
      "rm -vrf x",
      "rm x -rf",
      "rm --recursive --force x",
      "rm --force --recursive x",
      "rm -r --force x",
      "sudo rm -rf x",
      "sudo -E rm -r -f x",
      "/bin/rm -rf x",
      "rm -Recurse -Force x",
      "rm .\\dist -Recurse -Force",
      "rm -r -Force x",
      "ri -Recurse x",
      "Remove-Item x -r -fo",
      "del -Recurse x",
      "del /s /q x",
      "del /q /s x",
      "del /f /q /s x",
      "rmdir /q /s x",
      "rd /s/q x",
      "rd x /s /q",
      "rd x /s/q",
      "cmd /c rmdir /s /q x",
      "cmd.exe /c rd /q /s x",
      'cmd /c "rmdir /s /q x"',
      "git -C sub reset --hard",
      "git reset -q --hard",
      "git -C sub push --force",
      "git -C sub push origin main -f",
      "git push -uf origin main",
      "git push origin main -fu",
      "git push origin +main",
      "git -C sub clean -fdx",
    ])
      assert.equal(decide(c), "deny", c);
  });

  it("leaves harmless commands alone", () => {
    for (const c of [
      "rm notes.txt",
      "rm -f notes.txt",
      "rm recurse.txt",
      "rm perf-report.txt",
      "git push origin main",
      "git push -u origin feature-fix",
      "git push origin fix-rf",
      "git push origin HEAD:refs/heads/f",
      "git -C sub push origin main",
      "git -C sub status",
      "git reset --soft HEAD~1",
      "git reset src/a.ts",
      "git clean -n",
      "del notes.txt",
      "del /q notes.txt",
      "rmdir empty",
      "rd empty",
      "Remove-Item notes.txt",
      "Remove-Item .\\src\\old.ts -Force",
      "cmd /c dir /s",
      "cmd /c del notes.txt",
      "npm run clean",
      "grep -rf patterns src",
    ])
      assert.equal(decide(c), "allow", c);
  });

  it("has no pattern twice", () => {
    assert.equal(new Set(DESTRUCTIVE_COMMANDS).size, DESTRUCTIVE_COMMANDS.length);
  });

  const old = (
    [
      "rm -rf *",
      "rm -fr *",
      "git push --force*",
      "git push -f*",
      "git push * --force*",
      "git push * -f",
      "git push * -f *",
      "git reset --hard*",
      "git clean -*f*",
      "Remove-Item *-Recurse*",
      "rmdir /s*",
      "rd /s*",
    ] as const
  ).map((resource): PermissionRule => ({ action: "shell", resource, effect: "deny" }));
  const own: PermissionRule = { action: "shell", resource: "npm *", effect: "ask" };

  it("still reads a session set by 0.2.5 as Auto, with the user's rules after it", () => {
    assert.deepEqual(classifyRules([...old, own], [BUILD]), { mode: "auto", modeRules: old, custom: [own] });
    assert.deepEqual(classifyRules([...auto, own], [BUILD]).custom, [own]);
    assert.equal(classifyRules([...presetRules("auto", null, []), ...old], [BUILD]).mode, "auto");
  });

  it("brings it up to date when the mode is applied again", async () => {
    const { c, client } = setup();
    client.rules = { build: BUILD };
    await c.setDirectory(DIR);
    await c.send("hi", []);
    await c.setSessionRules([...old, own]);
    assert.equal(c.approvalView().mode, "auto");
    await c.setApprovalMode("auto", "session");
    assert.deepEqual(client.callsTo("setSessionPermissions").at(-1)?.args[1], [...auto, own]);
  });
});

describe("reconnecting", () => {
  it("counts the reconnects that fail, from zero after each open stream", async () => {
    let open = true;
    const client = new HttpOpenCodeClient(
      { url: "http://127.0.0.1:1" },
      (async () => {
        if (!open) throw new TypeError("fetch failed");
        open = false;
        return new Response("");
      }) as unknown as typeof fetch,
      [1],
    );
    const seen: number[] = [];
    const sub = client.subscribe({
      onEvent() {},
      onOpen() {},
      onClose(_e, failures) {
        seen.push(failures);
        if (seen.length === 3) open = true;
      },
    });
    await until(() => seen.length >= 5);
    sub.dispose();
    assert.deepEqual(seen.slice(0, 5), [0, 1, 2, 0, 1]);
  });
});

describe("the review: BOMs and line endings", () => {
  const BOM = "\uFEFF";
  const sides = {
    before: `${BOM}using A;\r\nclass X {}\r\n`,
    after: `${BOM}using B;\r\nusing A;\r\nclass X {}\r\n`,
  };

  it("places and undoes a change on the first line of a file with a BOM", () => {
    const r = fileHunks(sides, "");
    assert.ok(r.kind === "hunks");
    assert.equal(r.hunks.length, 1);
    const doc = sides.after.slice(1); // as VS Code's getText() gives it
    const [p] = placeHunks(r.after, toLines(doc), r.hunks);
    assert.ok(p.kind === "ok");
    const u = undoEdit(doc, p, r.hunks[0]);
    assert.equal(doc.slice(0, u.start) + u.text + doc.slice(u.end), sides.before.slice(1));
  });

  it("stages such a change with the BOM the stored file has", () => {
    const r = fileHunks(sides, "");
    assert.ok(r.kind === "hunks");
    const kept = new Set(r.hunks.map((h) => h.id));
    const k = keptPatch({
      rel: "x.cs",
      status: "modified",
      index: sides.before,
      file: r,
      kept,
      newFileEol: "\n",
    });
    assert.equal(k.staged, 1);
    assert.match(k.patch, /^-\uFEFFusing A;\r$/m);
    assert.match(k.patch, /^\+\uFEFFusing B;\r$/m);
    assert.match(k.patch, /^\+using A;\r$/m);
  });

  it("knows the line ending the agent changed", () => {
    assert.equal(changedEol({ before: "a\r\nb\r\n", after: "a\nB\n" }), "\r\n");
    assert.equal(changedEol({ before: "a\n", after: "b\n" }), null);
    assert.equal(changedEol({ before: "", after: "b\n" }), null);
    const r = fileHunks({ before: "a\r\nb\r\n", after: "a\nb\n" }, "");
    assert.ok(r.kind === "file" && r.reason === "line-endings");
  });
});

describe("agent and instruction files", () => {
  const FILE = [
    "---",
    "mode: all",
    "permissions:",
    "  - action: edit",
    '    resource: "*"',
    "    effect: deny",
    "# - action: webfetch",
    "  - action: shell",
    '    resource: "*"',
    "    effect: ask",
    "# about the color",
    "color: red",
    "---",
    "Prompt",
    "",
  ].join("\n");

  it("replaces a list with an unindented comment inside it whole, and keeps the comment", () => {
    const d = draftFromFile(FILE, "docs", "project").draft;
    const out = updateAgentFile(FILE, { ...d, permissions: { ...d.permissions, shell: "deny" } });
    assert.equal(draftFromFile(out, "docs", "project").draft.permissions.shell, "deny");
    assert.equal(out.match(/action: shell/g)?.length, 1);
    assert.match(out, /# - action: webfetch\n# about the color\ncolor: red/);
  });

  it("reads UTF-8 only, BOM kept", async () => {
    assert.equal(utf8Text(Buffer.from("\uFEFFé")), "\uFEFFé");
    assert.equal(utf8Text(Buffer.from("caf\xe9", "latin1")), null);
    assert.equal(utf8Text(Buffer.from("\uFEFFab", "utf16le")), null);
    assert.equal(utf8Text(Buffer.from("ab", "utf16le")), null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocs-audit-"));
    try {
      fs.mkdirSync(path.join(dir, "agents"));
      fs.writeFileSync(path.join(dir, "agents", "x.md"), Buffer.from("caf\xe9", "latin1"));
      assert.equal((await scanAgentFiles([dir], dir)).get("x")?.text, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("commit message prompt", () => {
  it("names a file that looks sensitive and leaves its diff out", () => {
    const { text } = diffForPrompt([
      { path: "app/.env", patch: "+TOKEN=hunter2" },
      { path: "src/a.ts", patch: "+const a = 1;" },
    ]);
    assert.doesNotMatch(text, /hunter2/);
    assert.match(text, /app\/\.env: changed, diff left out/);
    assert.match(text, /const a = 1/);
  });
});

// ------------------------------------------------------------- VS Code side

type Edit =
  | { kind: "text"; uri: Uri; edits: Array<{ text?: string; eol?: number }> }
  | { kind: "create"; uri: Uri; contents?: Uint8Array }
  | { kind: "delete"; uri: Uri };

class Uri {
  constructor(
    readonly scheme: string,
    readonly fsPath: string,
  ) {}
  static file(p: string) {
    return new Uri("file", p);
  }
  static joinPath(u: Uri, ...rest: string[]) {
    return new Uri(u.scheme, path.join(u.fsPath, ...rest));
  }
  static parse(s: string) {
    return new Uri("x", s);
  }
  get path() {
    return this.fsPath;
  }
  toString() {
    return `${this.scheme}:${this.fsPath}`;
  }
}

class WorkspaceEdit {
  readonly ops: Edit[] = [];
  set(uri: Uri, edits: Array<{ text?: string; eol?: number }>) {
    this.ops.push({ kind: "text", uri, edits });
  }
  createFile(uri: Uri, o?: { contents?: Uint8Array }) {
    this.ops.push({ kind: "create", uri, contents: o?.contents });
  }
  deleteFile(uri: Uri) {
    this.ops.push({ kind: "delete", uri });
  }
}

/** What the stand-in saw and answers. */
const vs = {
  applied: [] as Edit[],
  asked: [] as string[],
  answer: undefined as string | undefined,
  docs: new Map<string, string>(),
  settings: {} as Record<string, unknown>,
  workspaceSettings: {} as Record<string, unknown>,
  updates: [] as Array<[string, unknown, number]>,
};

class Emitter {
  event = () => ({ dispose() {} });
  fire() {}
  dispose() {}
}
const disposable = { dispose() {} };
const ask = async (message: string) => (vs.asked.push(message), vs.answer);

function fakeVscode(): Record<string, unknown> {
  const events = (target: Record<string, unknown>) =>
    new Proxy(target, {
      get: (t, k) => (k in t ? t[k as string] : /^onDid/.test(String(k)) ? () => disposable : undefined),
    });
  return {
    Uri,
    WorkspaceEdit,
    EventEmitter: Emitter,
    CodeActionKind: {},
    ThemeColor: class {},
    ThemeIcon: class {},
    Position: class {},
    Range: class {},
    CodeLens: class {
      constructor(
        readonly range: unknown,
        readonly command: unknown,
      ) {}
    },
    TextEdit: {
      replace: (_r: unknown, text: string) => ({ text }),
      setEndOfLine: (eol: number) => ({ eol }),
    },
    EndOfLine: { LF: 1, CRLF: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    OverviewRulerLane: { Left: 1 },
    StatusBarAlignment: { Right: 2 },
    env: { language: "en" },
    extensions: { getExtension: () => undefined },
    languages: { registerCodeLensProvider: () => disposable },
    commands: { registerCommand: () => disposable, executeCommand: async () => undefined },
    window: events({
      visibleTextEditors: [],
      createTextEditorDecorationType: () => disposable,
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      showWarningMessage: ask,
      showInformationMessage: ask,
      showErrorMessage: ask,
    }),
    workspace: events({
      textDocuments: [],
      saveAll: async () => true,
      workspaceFolders: [],
      openTextDocument: async (uri: Uri) => {
        const text = vs.docs.get(uri.toString()) ?? "";
        return { uri, getText: () => text, positionAt: (n: number) => n };
      },
      applyEdit: async (e: WorkspaceEdit) => (vs.applied.push(...e.ops), true),
      getConfiguration: (section: string) => ({
        get: (k: string, d: unknown) => vs.settings[`${section}.${k}`] ?? d,
        inspect: (k: string) => ({ workspaceValue: vs.workspaceSettings[`${section}.${k}`] }),
        update: async (k: string, v: unknown, target: number) => void vs.updates.push([k, v, target]),
      }),
    }),
  };
}

type Loader = { _load: (request: string, ...rest: unknown[]) => unknown };

describe("the VS Code side", () => {
  const loader = Module as unknown as Loader;
  const load = loader._load;
  let AgentReview: typeof import("../src/host/review").AgentReview;
  let ChatViewProvider: typeof import("../src/host/chatView").ChatViewProvider;
  let InstructionsHost: typeof import("../src/host/instructions").InstructionsHost;
  let config: typeof import("../src/host/config");

  before(async () => {
    const fake = fakeVscode();
    loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
      return request === "vscode" ? fake : load.call(this, request, ...rest);
    };
    ({ AgentReview } = await import("../src/host/review.js"));
    ({ ChatViewProvider } = await import("../src/host/chatView.js"));
    ({ InstructionsHost } = await import("../src/host/instructions.js"));
    config = await import("../src/host/config.js");
  });
  after(() => {
    loader._load = load;
  });
  beforeEach(() => {
    vs.applied = [];
    vs.asked = [];
    vs.answer = undefined;
    vs.docs.clear();
    vs.settings = {};
    vs.workspaceSettings = {};
    vs.updates = [];
  });

  const memento = () => new MemoryStore() as unknown as vscode.Memento;
  const log = silent as unknown as ConstructorParameters<typeof AgentReview>[2];

  describe("Keep / Undo", () => {
    interface F {
      path: string;
      status: FileChange["status"];
      before: string;
      after: string;
      /** The document now, when it is not the agent's. */
      now?: string;
      outside?: boolean;
    }
    const uriOf = (f: string) => Uri.file(path.join("/r", f)) as unknown as vscode.Uri;

    async function review(files: F[], store = memento(), session: { partial?: boolean } = {}) {
      const of = (p: string) => files.find((f) => f.path === p)!;
      for (const f of files) vs.docs.set(uriOf(f.path).toString(), f.now ?? f.after);
      const source: ReviewSource = {
        session: () => ({
          id: "ses_1",
          version: 1,
          files: files.map((f) => ({ path: f.path, status: f.status, additions: 1, deletions: 0 })),
          ...session,
        }),
        outside: (p) => !!of(p).outside,
        sides: (p) => ({ before: of(p).before, after: of(p).after }),
        patch: () => "",
        resolve: (p) => path.join("/r", p),
        git: () => undefined,
        changed() {},
        openDiff: async () => {},
      };
      const r = new AgentReview(store, source, log);
      r.sync();
      await new Promise((ok) => setTimeout(ok, 20));
      return r;
    }

    it("Undo all leaves files changed outside the agent's steps, and says so", async () => {
      const r = await review([
        { path: "agent.ts", status: "added", before: "", after: "x\n" },
        { path: "mine.ts", status: "added", before: "", after: "y\n", outside: true },
      ]);
      vs.answer = "Undo all";
      await r.undoAll();
      assert.deepEqual(
        vs.applied.map((e) => [e.kind, path.basename(e.uri.fsPath)]),
        [["delete", "agent.ts"]],
      );
      assert.match(vs.asked[0], /1 file changed outside the agent's steps/);
      assert.equal(r.view()?.files["mine.ts"].undecided, 1);
      // Only the user's own is left: said, not undone.
      await r.undoAll();
      assert.equal(vs.applied.length, 1);
      assert.match(vs.asked.at(-1)!, /made outside the agent's steps/);
    });

    it("Undo file still deletes one, but does not call it the agent's", async () => {
      const r = await review([{ path: "mine.ts", status: "added", before: "", after: "y\n", outside: true }]);
      const lens = r.provideCodeLenses({ uri: uriOf("mine.ts") } as vscode.TextDocument)[0];
      assert.match(lens.command!.title, /^Changed outside the agent's steps/);
      vs.answer = "Delete file";
      await r.undoFile(uriOf("mine.ts"));
      assert.match(vs.asked[0], /created outside the agent's steps/);
      assert.equal(vs.applied[0].kind, "delete");
    });

    it("restores a deleted file byte for byte", async () => {
      const before = "\uFEFFa\nb\n";
      const r = await review([{ path: "gone.sh", status: "deleted", before, after: "" }]);
      await r.undoFile(uriOf("gone.sh"));
      const [e] = vs.applied;
      assert.ok(e.kind === "create");
      assert.equal(Buffer.from(e.contents!).toString("utf8"), before);
    });

    it("Undo file puts the line ending back too, unless something is kept", async () => {
      const f: F = { path: "a.txt", status: "modified", before: "a\r\nb\r\nc\r\n", after: "A\nb\nC\n" };
      const eols = () => vs.applied.flatMap((e) => (e.kind === "text" ? e.edits : [])).map((e) => e.eol);
      const r = await review([f]);
      await r.undoFile(uriOf("a.txt"));
      assert.deepEqual(eols(), [undefined, undefined, 2]);
      vs.applied = [];
      const kept = await review([f]);
      await kept.keep(uriOf("a.txt"), kept.testApi.entries()[0].hunks[0]);
      await kept.undoFile(uriOf("a.txt"));
      assert.deepEqual(eols(), [undefined]);
    });

    it("a file whose line endings alone changed is left to review, and can be undone", async () => {
      const r = await review([{ path: "a.txt", status: "modified", before: "a\r\nb\r\n", after: "a\nb\n" }]);
      assert.equal(r.view()?.undecided, 1);
      assert.deepEqual(await r.undoFile(uriOf("a.txt")), { undone: 1, left: 0 });
      const [e] = vs.applied;
      assert.ok(e.kind === "text");
      assert.equal(e.edits.at(-1)?.eol, 2);
    });

    it("keeps decisions on files it cannot see while only part of the session is known", async () => {
      const store = memento();
      const all: F[] = [
        { path: "early.ts", status: "modified", before: "a\n", after: "b\n" },
        { path: "late.ts", status: "modified", before: "a\n", after: "b\n" },
      ];
      const r = await review(all, store);
      await r.keepFile(uriOf("early.ts"));
      await review([all[1]], store, { partial: true });
      assert.equal((await review(all, store)).view()?.files["early.ts"].kept, 1);
    });
  });

  it("Remember this refuses an AGENTS.md that is not UTF-8 instead of damaging it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocs-audit-"));
    try {
      const file = path.join(dir, "AGENTS.md");
      const bytes = Buffer.from("\uFEFF# Rules\r\n", "utf16le");
      fs.writeFileSync(file, bytes);
      const host = new InstructionsHost({
        controller: () =>
          ({
            configSources: async () => ({ directories: [], documentAgents: {} }),
            projectDirectory: async () => dir,
            commands: [],
          }) as unknown as SessionController,
        folder: () => dir,
        post() {},
        log: silent as never,
      });
      host.ask = async () => "use tabs";
      host.confirm = async () => "Add";
      assert.equal(await host.remember("x"), false);
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.match(vs.asked[0], /not UTF-8/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("changes a setting where it is in effect, and searches without what the user excludes", () => {
    assert.equal(config.settingTarget("activity"), 1);
    vs.workspaceSettings["opencodeSidecar.activity"] = "grouped";
    assert.equal(config.settingTarget("activity"), 2);
    vs.settings["search.exclude"] = {
      "**/out": true,
      "**/keep": false,
      "**/*.js": { when: "$(basename).ts" },
    };
    assert.equal(config.searchExclude(), "{**/node_modules/**,**/.git/**,**/out}");
  });

  describe("the chat", () => {
    interface Inner {
      controller: unknown;
      attachments: unknown[];
      connection: { kind: string };
      handle(m: unknown): Promise<void>;
      post(m: HostMessage): void;
      viewState(): unknown;
      postState(): void;
      doConnect(): Promise<void>;
      findCli(): unknown;
      teardown(): void;
    }
    function chat(controller?: unknown) {
      const context = {
        workspaceState: memento(),
        globalState: Object.assign(memento(), { setKeysForSync() {} }),
        globalStorageUri: Uri.file(os.tmpdir()),
        extensionUri: Uri.file("/ext"),
        secrets: { onDidChange: () => disposable, get: async () => undefined },
      } as unknown as vscode.ExtensionContext;
      const p = new ChatViewProvider(context, log) as unknown as Inner;
      const posted: HostMessage[] = [];
      p.post = (m) => void posted.push(m);
      p.viewState = () => ({});
      p.postState = () => {};
      if (controller) p.controller = { outsideChanges: new Set(), ...controller };
      const restored = () => posted.flatMap((m) => (m.type === "restoreInput" ? [m.text] : []));
      return { p, restored };
    }

    it("puts back a message, command or shell line that did not go", async () => {
      const no = async () => false;
      const { p, restored } = chat({ send: no, runCommand: no, runShell: no });
      await p.handle({ type: "send", text: "hello" });
      await p.handle({ type: "runCommand", name: "review", text: "src a" });
      await p.handle({ type: "runCommand", name: "init", text: "" });
      await p.handle({ type: "shellCommand", command: "npm test" });
      assert.deepEqual(restored(), ["hello", "/review src a", "/init", "!npm test"]);
      const away = chat();
      await away.p.handle({ type: "send", text: "hello" });
      assert.deepEqual(away.restored(), ["hello"], "also when the connection went meanwhile");
    });

    it("puts nothing back when it went", async () => {
      const yes = async () => true;
      const { p, restored } = chat({ send: yes, runCommand: yes, runShell: yes });
      await p.handle({ type: "send", text: "hello" });
      await p.handle({ type: "runCommand", name: "init", text: "" });
      await p.handle({ type: "shellCommand", command: "ls" });
      assert.deepEqual(restored(), []);
    });

    it("keeps a file attached while the message was on its way", async () => {
      const file = (id: string) => ({ kind: "file", id, relPath: id, absPath: `/r/${id}` });
      const { p } = chat();
      let sent: unknown[] = [];
      p.controller = {
        send: async (_t: string, list: unknown[]) => {
          p.attachments.push(file("late"));
          sent = list;
          return true;
        },
      };
      p.attachments = [file("first")];
      await p.handle({ type: "send", text: "hello" });
      assert.deepEqual(sent, [file("first")]);
      assert.deepEqual(p.attachments, [file("late")]);
    });

    it("looks for the server again after failed reconnects, and keeps the conversation meanwhile", async () => {
      const state = fs.mkdtempSync(path.join(os.tmpdir(), "ocs-audit-"));
      const was = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = state;
      fs.mkdirSync(path.join(state, "opencode"));
      const register = (port: number) =>
        fs.writeFileSync(
          path.join(state, "opencode", "service.json"),
          JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: 1 }),
        );
      const serve = async () => {
        const server = http.createServer((_q, r) => r.end(JSON.stringify({ version: "2.4.2", pid: 1 })));
        await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
        return { server, port: (server.address() as AddressInfo).port };
      };
      const first = await serve();
      const second = await serve();
      const subscribe = HttpOpenCodeClient.prototype.subscribe;
      const streams: EventHandlers[] = [];
      HttpOpenCodeClient.prototype.subscribe = (h) => {
        streams.push(h);
        return { dispose() {} };
      };
      const { p } = chat();
      p.findCli = () => ({ found: true, path: "opencode", source: "PATH" });
      try {
        register(first.port);
        await p.doConnect();
        const controller = p.controller;
        assert.equal(p.connection.kind, "connected");
        // Stopped: the card with Start OpenCode, over the same conversation.
        fs.rmSync(path.join(state, "opencode", "service.json"));
        streams[0].onClose("closed", 0);
        streams[0].onClose("refused", REDISCOVER_AFTER - 1);
        assert.equal(p.connection.kind, "connecting");
        streams[0].onClose("refused", REDISCOVER_AFTER);
        await until(() => p.connection.kind === "not-running");
        assert.equal(p.controller, controller);
        streams[0].onClose("refused", REDISCOVER_AFTER + 1);
        assert.equal(p.connection.kind, "not-running", "the card does not flicker");
        // The same server is back: nothing is dropped, the stream picks it up.
        register(first.port);
        streams[0].onClose("refused", REDISCOVER_AFTER + 2);
        await new Promise((ok) => setTimeout(ok, 100));
        assert.equal(p.controller, controller);
        streams[0].onOpen();
        assert.equal(p.connection.kind, "connected");
        assert.equal(p.controller, controller);
        // It moved to another port: connected there.
        register(second.port);
        streams[0].onClose("closed", 0);
        streams[0].onClose("refused", REDISCOVER_AFTER);
        await until(() => streams.length === 2 && p.connection.kind === "connected");
        assert.notEqual(p.controller, controller);
      } finally {
        p.teardown();
        HttpOpenCodeClient.prototype.subscribe = subscribe;
        if (was === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = was;
        first.server.close();
        second.server.close();
        fs.rmSync(state, { recursive: true, force: true });
      }
    });
  });
});
