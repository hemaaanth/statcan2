import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { apiRoutes } from "./api.ts";
import { chartRoutes } from "./chart_api.ts";
import { openFromEnv } from "./config.ts";
import { pageRoutes } from "./pages.ts";
import { ogRoutes } from "./og.ts";
import { mcpRoutes } from "./mcp_http.ts";
import { closePngRenderer } from "./png.ts";
import { planRoutes } from "./plan.ts";
import { searchBackend, useLegacyPlanner } from "./planner.ts";
import { warmSearch } from "./search/catalog.ts";
import { checkSearchArtifacts } from "./search/artifacts.ts";

const { db, captureDir } = await openFromEnv();
// Log the search build (bundled in /app/data/ref, or the env override) once; a bad file falls back instead of failing a search.
if (!useLegacyPlanner()) checkSearchArtifacts();
// Load the search catalog and the query embedder now, so the first search does not pay for them.
if (!useLegacyPlanner()) warmSearch(searchBackend(db));
const app = new Hono();
// After the handler, so streamed file responses and HTML pages carry the build IDs too.
app.use("*", async (c, next) => {
  await next();
  c.res.headers.set("X-Statcan-Build", db.manifest.build_id);
  c.res.headers.set("X-Statcan-Normalized-Build", db.normalized.build_id);
});
app.route("/api/v1", apiRoutes({ db, captureDir }));
app.route("/api/v1", chartRoutes({ db }));
app.route("/api", mcpRoutes(db, async (spec) => app.request("/api/v1/view.png", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(spec) })));
app.route("/api/v1", planRoutes({ db }));
app.route("/og", ogRoutes({ db }));
app.route("/", pageRoutes({ db, captureDir }));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal error", ...db.provenance }, 500);
});

const port = Number(process.env.PORT ?? 3000);
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" });
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    server.close();
    await closePngRenderer();
    db.close();
    process.exit(0);
  });
}
console.log(`build ${db.manifest.build_id}, normalized ${db.normalized.build_id}: ${db.info.size} inventory records, ${db.manifest.summary.ok ?? 0} queryable tables, listening on ${port}`);
