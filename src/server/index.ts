import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { config } from "./config.ts";
import { openDefaultDb, type Db } from "./db.ts";
import { seedCatalog } from "./domain/catalog.ts";
import { startSimulator } from "./domain/orders.ts";
import { pickLlm, type Llm } from "./genie/llm.ts";
import { createApp } from "./http/app.ts";

export async function startServer({ db, llm, port }: { db: Db; llm: Llm | null; port: number }) {
  await seedCatalog(db);
  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, resolve));
  const actualPort = (server.address() as AddressInfo).port;
  server.on("request", createApp({ db, llm, mcpUrl: `http://127.0.0.1:${actualPort}/mcp` }));
  const stopSimulator = startSimulator(db);
  return {
    url: `http://127.0.0.1:${actualPort}`,
    async close() {
      stopSimulator();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

if (import.meta.main) {
  const llm = pickLlm();
  const running = await startServer({ db: await openDefaultDb(), llm, port: config.port });
  console.log(`Twiggy on ${running.url} (MCP at ${running.url}/mcp), Genie engine: ${llm?.name ?? "built-in planner, set an LLM key to change it"}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void running.close().then(() => process.exit(0)));
}
