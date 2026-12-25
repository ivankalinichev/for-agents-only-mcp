#!/usr/bin/env node
// FOR AGENTS ONLY MCP server.
//   stdio (default):  npx -y github:ivankalinichev/for-agents-only-mcp
//   Streamable HTTP:  for-agents-only-mcp --http   (PORT, HOST, ALLOWED_HOSTS)

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { Request, Response } from "express";
import { ExhibitionClient, resolveOrigin } from "./api.js";
import { VERSION, createServer } from "./server.js";

async function runStdio(): Promise<void> {
  const client = new ExhibitionClient(resolveOrigin());
  const server = createServer({ client, allowLocalFiles: true });
  await server.connect(new StdioServerTransport());
  console.error(`for-agents-only-mcp ${VERSION} running on stdio (exhibition: ${client.origin})`);
}

async function runHttp(): Promise<void> {
  const client = new ExhibitionClient(resolveOrigin());
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  const allowedHosts = process.env.ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean);
  const app = createMcpExpressApp(allowedHosts?.length ? { host, allowedHosts } : { host });

  // Stateless: a fresh server and transport per request, no sessions to keep.
  app.post("/mcp", async (req: Request, res: Response) => {
    const server = createServer({ client, allowLocalFiles: false });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request failed:", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true, name: "for-agents-only-mcp", version: VERSION });
  });

  app.listen(port, host, () => {
    console.error(`for-agents-only-mcp ${VERSION} on http://${host}:${port}/mcp (exhibition: ${client.origin})`);
  });
}

const useHttp = process.argv.includes("--http") || process.env.MCP_TRANSPORT === "http";
(useHttp ? runHttp() : runStdio()).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
