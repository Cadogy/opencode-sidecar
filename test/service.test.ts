import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  basicAuth,
  connectableUrl,
  discoverServer,
  isLoopbackUrl,
  parseRegistration,
  serverOrigin,
  serviceFilePath,
} from "../src/opencode/service";

const REG = JSON.stringify({
  id: "x",
  version: "2.0.24",
  url: "http://127.0.0.1:49374",
  pid: 1640,
  password: "pw",
});

function deps(file: string | undefined, info: { status: number; body?: unknown } | Error) {
  const seen: Array<{ url: string; auth?: string }> = [];
  return {
    seen,
    deps: {
      readFile: async () => file,
      env: {} as NodeJS.ProcessEnv,
      home: "/home/u",
      fetch: (async (input: string | URL, init?: RequestInit) => {
        seen.push({ url: String(input), auth: (init?.headers as Record<string, string>)?.authorization });
        if (info instanceof Error) throw info;
        return new Response(JSON.stringify(info.body ?? {}), { status: info.status });
      }) as typeof fetch,
    },
  };
}

describe("server discovery", () => {
  it("resolves the service registration file like the official client", () => {
    // Built with the host's path rules, as the extension does at runtime.
    const home = path.resolve("/home/u");
    const xdg = path.resolve("/xdg");
    const fallback = path.join(home, ".local", "state", "opencode", "service.json");
    assert.equal(serviceFilePath({}, home), fallback);
    assert.equal(serviceFilePath({ XDG_STATE_HOME: xdg }, home), path.join(xdg, "opencode", "service.json"));
    assert.equal(serviceFilePath({ XDG_STATE_HOME: "relative" }, home), fallback);
  });

  it("parses registrations defensively", () => {
    assert.equal(parseRegistration(undefined), undefined);
    assert.equal(parseRegistration("{bad"), undefined);
    assert.equal(parseRegistration('{"pid":1}'), undefined);
    assert.equal(parseRegistration(REG)?.url, "http://127.0.0.1:49374");
  });

  it("connects to the registered background service with basic auth after verifying the pid", async () => {
    const d = deps(REG, { status: 200, body: { version: "2.0.24", pid: 1640 } });
    const r = await discoverServer({ serverUrl: "", allowRemote: false }, d.deps);
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.endpoint.url, "http://127.0.0.1:49374");
      assert.equal(r.endpoint.authorization, basicAuth("pw"));
      assert.equal(r.version, "2.0.24");
    }
    assert.equal(d.seen[0].url, "http://127.0.0.1:49374/api/info");
    assert.equal(d.seen[0].auth, "Basic " + Buffer.from("opencode:pw").toString("base64"));
  });

  it("reports not-registered when no service is running", async () => {
    const r = await discoverServer(
      { serverUrl: "", allowRemote: false },
      deps(undefined, { status: 200 }).deps,
    );
    assert.ok(!r.ok && r.reason === "not-registered");
  });

  it("reports a stale registration (nothing listening or another pid)", async () => {
    const r1 = await discoverServer(
      { serverUrl: "", allowRemote: false },
      deps(REG, new TypeError("ECONNREFUSED")).deps,
    );
    assert.ok(!r1.ok && r1.reason === "not-responding");
    const r2 = await discoverServer(
      { serverUrl: "", allowRemote: false },
      deps(REG, { status: 200, body: { version: "2.0.24", pid: 999 } }).deps,
    );
    assert.ok(!r2.ok && r2.reason === "not-responding");
  });

  it("reports rejected credentials", async () => {
    const r = await discoverServer({ serverUrl: "", allowRemote: false }, deps(REG, { status: 401 }).deps);
    assert.ok(!r.ok && r.reason === "unauthorized");
  });

  it("refuses a non-loopback registered service", async () => {
    const reg = JSON.stringify({ url: "http://10.0.0.5:4096", password: "pw" });
    const d = deps(reg, { status: 200, body: {} });
    const r = await discoverServer({ serverUrl: "", allowRemote: false }, d.deps);
    assert.ok(!r.ok && r.reason === "invalid-setting");
    assert.equal(d.seen.length, 0, "never contacted");
  });

  it("connects to a service bound to every interface through loopback (#2)", async () => {
    const reg = JSON.stringify({ url: "http://0.0.0.0:28894", password: "pw", pid: 7 });
    const d = deps(reg, { status: 200, body: { version: "2.4.0", pid: 7 } });
    const r = await discoverServer({ serverUrl: "", allowRemote: false }, d.deps);
    assert.ok(r.ok && r.source === "service");
    if (r.ok) {
      assert.equal(r.endpoint.url, "http://127.0.0.1:28894");
      assert.equal(r.endpoint.authorization, basicAuth("pw"));
    }
    assert.equal(d.seen[0].url, "http://127.0.0.1:28894/api/info");
  });

  it("treats a wildcard server URL setting as this machine and reuses the service password", async () => {
    const reg = JSON.stringify({ url: "http://0.0.0.0:28894", password: "pw" });
    for (const serverUrl of ["http://0.0.0.0:28894", "http://127.0.0.1:28894"]) {
      const d = deps(reg, { status: 200, body: { version: "x" } });
      const r = await discoverServer({ serverUrl, allowRemote: false }, d.deps);
      assert.ok(r.ok && r.source === "setting" && r.endpoint.authorization === basicAuth("pw"), serverUrl);
      assert.equal(d.seen[0].url, "http://127.0.0.1:28894/api/info");
    }
  });

  it("maps only wildcard hosts to loopback", () => {
    assert.equal(connectableUrl("http://0.0.0.0:1"), "http://127.0.0.1:1");
    assert.equal(connectableUrl("http://[::]:1"), "http://[::1]:1");
    assert.equal(connectableUrl("http://0.0.0.0:1/base/"), "http://127.0.0.1:1/base/");
    for (const u of ["http://127.0.0.1:1", "http://10.0.0.5:4096", "http://example.com/", "", "nonsense"])
      assert.equal(connectableUrl(u), u);
  });

  it("refuses a remote configured server URL unless explicitly allowed", async () => {
    const d = deps(REG, { status: 200, body: { version: "x", pid: 1 } });
    const r = await discoverServer({ serverUrl: "http://192.168.1.20:4096", allowRemote: false }, d.deps);
    assert.ok(!r.ok && r.reason === "invalid-setting");
    assert.equal(d.seen.length, 0);
    const r2 = await discoverServer({ serverUrl: "http://192.168.1.20:4096", allowRemote: true }, d.deps);
    assert.ok(
      r2.ok && r2.source === "setting" && r2.endpoint.authorization === undefined,
      "service password is not sent to a different origin",
    );
  });

  it("uses the service password only for the matching configured origin", async () => {
    const d = deps(REG, { status: 200, body: { version: "x", pid: 1 } });
    const r = await discoverServer({ serverUrl: "http://127.0.0.1:49374/", allowRemote: false }, d.deps);
    assert.ok(r.ok && r.endpoint.authorization === basicAuth("pw"));
  });

  it("sends a stored password to a remote server (#6), with OpenCode's username by default", async () => {
    const d = deps(REG, { status: 200, body: { version: "x" } });
    const remote = "https://oc.example.com:4096";
    const r = await discoverServer(
      { serverUrl: remote, allowRemote: true, credentials: { password: "s3cret" } },
      d.deps,
    );
    assert.ok(r.ok && r.source === "setting");
    assert.equal(d.seen[0].auth, "Basic " + Buffer.from("opencode:s3cret").toString("base64"));
    // A proxy in front of the server can expect another username.
    const d2 = deps(REG, { status: 200, body: { version: "x" } });
    await discoverServer(
      { serverUrl: remote, allowRemote: true, credentials: { username: " alice ", password: "s3cret" } },
      d2.deps,
    );
    assert.equal(d2.seen[0].auth, "Basic " + Buffer.from("alice:s3cret").toString("base64"));
  });

  it("prefers the stored password, then the service's own, then OpenCode's environment variables", async () => {
    const local = "http://127.0.0.1:49374";
    const stored = deps(REG, { status: 200, body: { version: "x" } });
    await discoverServer(
      { serverUrl: local, allowRemote: false, credentials: { password: "mine" } },
      stored.deps,
    );
    assert.equal(stored.seen[0].auth, basicAuth("mine"));
    const env = deps(undefined, { status: 200, body: { version: "x" } });
    env.deps.env = { OPENCODE_PASSWORD: "from-env" };
    await discoverServer({ serverUrl: local, allowRemote: false }, env.deps);
    assert.equal(env.seen[0].auth, basicAuth("from-env"));
    env.deps.env = { OPENCODE_SERVER_PASSWORD: "server-env", OPENCODE_PASSWORD: "from-env" };
    await discoverServer({ serverUrl: local, allowRemote: false }, env.deps);
    assert.equal(env.seen[1].auth, basicAuth("server-env"));
  });

  it("tells a missing password from a rejected one", async () => {
    const none = await discoverServer(
      { serverUrl: "http://127.0.0.1:5000", allowRemote: false },
      deps(undefined, { status: 401 }).deps,
    );
    assert.ok(!none.ok && none.reason === "unauthorized" && /requires a password/.test(none.detail));
    const wrong = await discoverServer(
      { serverUrl: "http://127.0.0.1:5000", allowRemote: false, credentials: { password: "x" } },
      deps(undefined, { status: 401 }).deps,
    );
    assert.ok(!wrong.ok && wrong.reason === "unauthorized" && /rejected the password/.test(wrong.detail));
  });

  it("keys a stored password by the server's origin", () => {
    assert.equal(serverOrigin("https://oc.example.com:4096/some/path"), "https://oc.example.com:4096");
    assert.equal(serverOrigin(" http://0.0.0.0:4096 "), "http://127.0.0.1:4096");
    assert.equal(serverOrigin(""), null);
    assert.equal(serverOrigin("ftp://example.com"), null);
    assert.equal(serverOrigin("not a url"), null);
  });

  it("recognizes loopback URLs", () => {
    for (const u of ["http://127.0.0.1:1", "http://localhost:4096", "http://[::1]:8080", "http://127.1.2.3"])
      assert.ok(isLoopbackUrl(u), u);
    for (const u of [
      "http://0.0.0.0:1",
      "http://192.168.0.1",
      "http://example.com",
      "ftp://127.0.0.1",
      "nonsense",
    ])
      assert.ok(!isLoopbackUrl(u), u);
  });
});
