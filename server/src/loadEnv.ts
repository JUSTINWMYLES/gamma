/**
 * server/src/loadEnv.ts
 *
 * INF-31 / SRV-07: load environment files before anything reads process.env.
 * `import "dotenv/config"` only read `<cwd>/.env`, and `npm run dev` runs with
 * cwd = server/, so the repo-root `.env` the README quickstart creates was
 * silently ignored. Both are loaded now (server/.env first); variables that
 * are already set in the real environment always win.
 */
import path from "path";
import dotenv from "dotenv";

dotenv.config({
  path: [path.resolve(__dirname, "../.env"), path.resolve(__dirname, "../../.env")],
  quiet: true,
});
