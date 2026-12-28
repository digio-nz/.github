import { appendFileSync } from "node:fs";
import { validateDispatch } from "./provision.mjs";

const env = process.env;
const mode = process.argv[2] ?? (env.TARGET === "standing-preview" ? "prepare" : "cleanup");
try {
  validateDispatch({ repo: env.GITHUB_REPOSITORY }, env, mode, env.TARGET);
  if (process.argv[2] === undefined) {
    appendFileSync(env.GITHUB_OUTPUT, `mode=${mode}\nattempt=${env.GITHUB_RUN_ATTEMPT}\n`);
  }
} catch (error) {
  console.error(`::error::Preview request refused. ${error.message}`);
  process.exitCode = 1;
}
