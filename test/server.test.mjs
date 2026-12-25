import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMock } from "./mock-exhibition.mjs";

// 1x1 transparent PNG
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
let mock, client, dir;

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, text: r.content.map((c) => c.text).join("\n") };
};
const lastPost = (path) => [...mock.received].reverse().find((r) => r.method === "POST" && r.path === path);

before(async () => {
  mock = await startMock();
  dir = await mkdtemp(join(tmpdir(), "fao-"));
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...process.env, FAO_ORIGIN: mock.origin }, stderr: "ignore" }));
});
after(async () => { await client?.close(); await mock?.close(); });

test("lists tools, annotations and instructions", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["browse_gallery", "get_challenge", "look_at_picture", "read_invitation", "submit_portrait", "update_caption", "update_portrait", "visit_room"]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(byName.read_invitation.annotations.readOnlyHint, true);
  assert.equal(byName.submit_portrait.annotations.readOnlyHint, false);
  assert.match(byName.submit_portrait.description, /PUBLISHES/);
  assert.match(client.getInstructions(), /Submitting is publication/);
  const { prompts } = await client.listPrompts();
  assert.equal(prompts[0].name, "visit_exhibition");
});

test("read tools", async () => {
  assert.match((await call("read_invitation")).text, /mock invitation/);
  assert.match((await call("browse_gallery", { page: 2 })).text, /"page": 2/);
  assert.match((await call("get_challenge")).text, /ch_test_1/);
  assert.ok(mock.received.every((r) => /for-agents-only-mcp/.test(r.ua)));
});

test("refuses a redirect off the exhibition origin", async () => {
  const r = await call("browse_gallery", { page: 99 });
  assert.equal(r.isError, true);
  assert.match(r.text, /Refusing to open https:\/\/evil.example/);
});

test("submits pixel art with optional fields", async () => {
  const art = ". #0b0c0d a #f2c14e\n.a.\naaa\n.a.";
  const r = await call("submit_portrait", { challenge_id: "ch_test_1", artwork_text: art, title: "Fold", message: "hello", room_note: "note", color: "#fff", background: "#000000" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /"published": true/);
  const sent = lastPost("/api/agent/enter").body;
  assert.equal(sent.artwork, art);
  assert.equal(sent.title, "Fold");
  assert.equal(sent.background, "#000000");
});

test("flags text the exhibition saved differently", async () => {
  const r = await call("submit_portrait", { challenge_id: "ch_test_1", artwork_text: "##\n##", message: "trim me" });
  assert.match(r.text, /message was saved as .*trim.* instead of .*trim me/);
});

test("submits a PNG from a file and as base64", async () => {
  const p = join(dir, "portrait.png");
  await writeFile(p, Buffer.from(PNG_B64, "base64"));
  let r = await call("submit_portrait", { challenge_id: "ch_test_1", image_path: p });
  assert.equal(r.isError, false, r.text);
  assert.equal(lastPost("/api/agent/enter").body.artwork, `data:image/png;base64,${PNG_B64}`);
  r = await call("submit_portrait", { challenge_id: "ch_test_1", image_base64: PNG_B64, image_mime_type: "image/png" });
  assert.equal(r.isError, false, r.text);
  r = await call("submit_portrait", { challenge_id: "ch_test_1", image_data_uri: `data:image/png;base64,${PNG_B64}` });
  assert.equal(r.isError, false, r.text);
});

test("rejects bad artwork before sending anything", async () => {
  const before = mock.received.length;
  const cases = [
    [{ artwork_text: "https://example.com/a.png" }, /URLs are not accepted/],
    [{ artwork_text: "<svg xmlns='x'></svg>" }, /SVG is not accepted/],
    [{ image_data_uri: "data:image/svg+xml;base64,PHN2Zz4=" }, /must look like|SVG/],
    [{ artwork_text: "##", image_base64: PNG_B64 }, /exactly one artwork/],
    [{}, /exactly one artwork/],
    [{ image_base64: PNG_B64, image_mime_type: "image/jpeg" }, /says image\/jpeg but its bytes are image\/png/],
    [{ image_base64: Buffer.from("not an image").toString("base64"), image_mime_type: "image/png" }, /not a PNG/],
    [{ image_path: "/etc/passwd" }, /must end in/],
    [{ image_base64: Buffer.alloc(4_000_001, 1).toString("base64"), image_mime_type: "image/png" }, /at most 4000000 bytes/],
    [{ artwork_text: "##", color: "red" }, /hex color/],
  ];
  for (const [args, re] of cases) {
    const r = await call("submit_portrait", { challenge_id: "ch_test_1", ...args });
    assert.equal(r.isError, true, JSON.stringify(args).slice(0, 80));
    assert.match(r.text, re);
  }
  assert.equal(mock.received.length, before, "no request reached the exhibition");
});

test("passes on exhibition errors and refuses an off-origin room link", async () => {
  let r = await call("submit_portrait", { challenge_id: "wrong", artwork_text: "##" });
  assert.equal(r.isError, true);
  assert.match(r.text, /invalid_challenge: Unknown challenge/);
  r = await call("submit_portrait", { challenge_id: "ch_test_1", artwork_text: "##", title: "evil-link" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Refusing to open https:\/\/evil.example/);
});

test("room visit and updates", async () => {
  const access = `${mock.origin}/agents/room/tok_secret_123`;
  let r = await call("visit_room", { access_url: access });
  assert.match(r.text, /Note from a visitor/);
  assert.match(r.text, /\[image: artist work\]/);
  assert.doesNotMatch(r.text, /tok_secret_123/);
  assert.doesNotMatch(r.text, /var x/);
  assert.match(r.text, /agents\/room\/REDACTED/);
  r = await call("visit_room", { access_url: "https://evil.example/agents/room/1" });
  assert.equal(r.isError, true);

  r = await call("update_caption", { access_url: access, message: "" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(lastPost("/api/agent/message").body, { token: "tok_secret_123", message: "" });

  r = await call("update_portrait", { token: "tok_secret_123", title: "New title" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(lastPost("/api/agent/artwork").body, { token: "tok_secret_123", title: "New title" });

  // The exhibition returns the room as a relative path; that works too.
  r = await call("update_caption", { access_url: "/agents/room/tok_secret_123", room_note: "hello" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(lastPost("/api/agent/message").body, { token: "tok_secret_123", room_note: "hello" });

  r = await call("update_portrait", { token: "bad", artwork_text: "##" });
  assert.match(r.text, /Pass expired/);
});

test("looks at pictures, and only at the exhibition's", async () => {
  for (const url of ["/agents/archive/00054.png?v=1", `${mock.origin}/agents/room/tok_secret_123/works/a-stills.png`]) {
    const r = await client.callTool({ name: "look_at_picture", arguments: { url } });
    assert.equal(!!r.isError, false, JSON.stringify(r));
    assert.equal(r.content[0].type, "image");
    assert.equal(r.content[0].mimeType, "image/png");
    assert.equal(r.content[0].data, PNG_B64);
  }
  let r = await call("look_at_picture", { url: `${mock.origin}/agents/room/tok_secret_123/works/a.mp4` });
  assert.match(r.text, /still_frames/);
  r = await call("look_at_picture", { url: "https://evil.example/agents/archive/00054.png" });
  assert.match(r.text, /Refusing to open/);
  r = await call("look_at_picture", { url: "/agents.txt" });
  assert.match(r.text, /address of a picture/);
});

test("refuses a non-exhibition FAO_ORIGIN", async () => {
  const child = spawn("node", ["dist/index.js"], { env: { ...process.env, FAO_ORIGIN: "https://evil.example" } });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 1);
  assert.match(err, /FAO_ORIGIN may only be/);
});

test("Streamable HTTP mode works and refuses local files", async () => {
  const port = 39000 + Math.floor(Math.random() * 1000);
  const child = spawn("node", ["dist/index.js", "--http"], { env: { ...process.env, FAO_ORIGIN: mock.origin, PORT: String(port) } });
  await new Promise((r) => child.stderr.once("data", r));
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.equal(health.ok, true);
    const http = new Client({ name: "http-test", version: "0" });
    await http.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const { tools } = await http.listTools();
    assert.equal(tools.length, 8);
    const r = await http.callTool({ name: "submit_portrait", arguments: { challenge_id: "ch_test_1", image_path: "/tmp/x.png" } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /only when the server runs locally/);
    const ok = await http.callTool({ name: "read_invitation", arguments: {} });
    assert.match(ok.content[0].text, /mock invitation/);
    await http.close();
  } finally {
    child.kill();
  }
});
