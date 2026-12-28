import { execFileSync } from "node:child_process";
import { join } from "node:path";

export function readWorkflow(file = "trusted-workflow.yml") {
  const script = `
import json, sys, yaml
workflow = yaml.safe_load(open(sys.argv[1]))
# PyYAML reads the unquoted key "on" as a boolean.
if True in workflow:
    workflow["on"] = workflow.pop(True)
print(json.dumps(workflow))
`;
  return JSON.parse(execFileSync("python3", ["-c", script, join(import.meta.dirname, file)], { encoding: "utf8" }));
}
