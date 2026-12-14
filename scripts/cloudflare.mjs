import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const manifestPath = require.resolve("@opennextjs/cloudflare/package.json");
const cli = join(dirname(manifestPath), require(manifestPath).bin["opennextjs-cloudflare"]);
const generatedEnv = ".open-next/cloudflare/next-env.mjs";
const emptyEnv = ["production", "development", "test"]
  .map((mode) => `export const ${mode} = {};\n`)
  .join("");

const [command, ...args] = process.argv.slice(2);
const isBuild = command === "build";
if (!isBuild && command !== "preview" && command !== "deploy") {
  throw new Error("Expected an OpenNext build, preview, or deploy command.");
}

if (!isBuild && (!existsSync(generatedEnv) || readFileSync(generatedEnv, "utf8") !== emptyEnv)) {
  throw new Error("Run npm run cf:build to prepare a Worker that uses runtime secrets.");
}

const result = spawnSync(process.execPath, [cli, command, ...args], { stdio: "inherit" });

// OpenNext writes dotenv values into its generated Worker module. This app uses Wrangler bindings instead.
if (isBuild && existsSync(generatedEnv)) writeFileSync(generatedEnv, emptyEnv);
if (result.error) throw result.error;
if (result.status === 0 && isBuild && !existsSync(generatedEnv)) {
  throw new Error("OpenNext did not produce the expected Worker environment module.");
}
process.exitCode = result.status ?? 1;
