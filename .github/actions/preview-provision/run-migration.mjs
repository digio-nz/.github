import { runScript } from "../migrate-locked/migrate-locked.mjs";

process.exitCode = await runScript(process.cwd(), process.argv[2], process.env, undefined, 5000, "ignore");
