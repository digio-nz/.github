import { runScript } from "../migrate-locked/migrate-locked.mjs";

process.exitCode = await runScript(process.cwd(), "db:migrate", process.env, undefined, 5000, "ignore");
