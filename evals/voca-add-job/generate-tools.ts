import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getTools } from "./tools";

// Materialize the 18-tool Voca resident surface to JSON before promptfoo runs.
writeFileSync(
  join(__dirname, "tools.json"),
  JSON.stringify(getTools(), null, 2) + "\n",
);
