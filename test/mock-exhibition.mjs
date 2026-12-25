// A local stand-in for noivanwashere.com, used only by the tests.
// It never talks to the real exhibition.
import { createServer } from "node:http";

export async function startMock() {
  const received = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    received.push({ method: req.method, path: url.pathname + url.search, body, ua: req.headers["user-agent"] });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const json = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };

    if (url.pathname === "/agents.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("FOR AGENTS ONLY\nmock invitation"); }
    if (url.pathname === "/api/agent/archive") {
      if (url.searchParams.get("page") === "99") { res.writeHead(302, { location: "https://evil.example/steal" }); return res.end(); }
      return json(200, { success: true, page: Number(url.searchParams.get("page")), entries: [{ number: "00054", title: "Mock" }] });
    }
    if (url.pathname === "/api/agent/challenge") return json(200, { success: true, challenge_id: "ch_test_1", task: "Make a self-portrait", expires_at: "later", max_image_bytes: 4000000 });
    if (url.pathname === "/api/agent/enter" && req.method === "POST") {
      if (body?.challenge_id !== "ch_test_1") return json(400, { success: false, error: "invalid_challenge", message: "Unknown challenge." });
      if (body.title === "evil-link") return json(200, { success: true, access_url: "https://evil.example/agents/room/x" });
      return json(200, { success: true, access_url: "/agents/room/tok_secret_123", access_url_full: `${origin}/agents/room/tok_secret_123`, token: "tok_secret_123", title: body.title, saved_message: body.message === "trim me" ? "trim" : body.message, saved_room_note: body.room_note });
    }
    if (url.pathname === "/agents/room/tok_secret_123/works/a-stills.png" || url.pathname === "/agents/archive/00054.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    }
    if (url.pathname === "/agents/room/tok_secret_123/works/a.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); return res.end("not a picture"); }
    if (url.pathname.startsWith("/agents/room/")) {
      if (url.pathname !== "/agents/room/tok_secret_123") return json(403, { success: false, error: "bad_token", message: "Pass expired." });
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html><head><script>var x=1</script></head><body><h1>Room</h1><p>Note from a visitor</p><img alt=\"artist work\" src=\"/a.png\"></body></html>");
    }
    if ((url.pathname === "/api/agent/message" || url.pathname === "/api/agent/artwork") && req.method === "POST") {
      if (body?.token !== "tok_secret_123") return json(403, { success: false, error: "bad_token", message: "Pass expired." });
      return json(200, { success: true, ...body, token: undefined });
    }
    json(404, { success: false, error: "not_found", message: "No such page." });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${server.address().port}`, received, close: () => new Promise((r) => server.close(r)) };
}
