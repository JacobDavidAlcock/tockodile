// Copies the skill to public/.well-known, and writes the index that `npx skills add` reads.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const name = "schedule-github-actions";
const root = new URL("../", import.meta.url);
const skill = readFileSync(new URL(`plugins/tockodile/skills/${name}/SKILL.md`, root));
const description = skill.toString().match(/^description: (.+)$/m)[1];
const out = new URL("public/.well-known/agent-skills/", root);
mkdirSync(new URL(`${name}/`, out), { recursive: true });
writeFileSync(new URL(`${name}/SKILL.md`, out), skill);
writeFileSync(new URL("index.json", out), `${JSON.stringify({
  $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
  skills: [{
    name,
    type: "skill-md",
    description,
    url: `/.well-known/agent-skills/${name}/SKILL.md`,
    digest: `sha256:${createHash("sha256").update(skill).digest("hex")}`,
  }],
}, null, 2)}\n`);
