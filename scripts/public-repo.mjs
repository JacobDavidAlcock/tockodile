// Keeps github.com/JacobDavidAlcock/tockodile-agents in step with this repository. Only the files in SHARED are ever copied.
//   npm run public -- push DIR   copies them to a clone of the public repository in DIR
//   npm run public -- pull DIR   copies them back here, after someone's change is merged there
// push stops if a shared file has changed there since the last copy, so that nobody's contribution is lost.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SHARED = [".claude-plugin", "plugins", "server.json"];
/** In the public repository: a digest of each shared file when it was last copied. */
const RECORD = ".github/shared-files.json";

const here = fileURLToPath(new URL("../", import.meta.url));
const [action, there] = process.argv.slice(2);
if (!["push", "pull"].includes(action) || !there || !existsSync(join(there, ".git"))) {
  console.error("Usage: npm run public -- push|pull DIR, where DIR is a clone of the public repository");
  process.exit(1);
}

/** Lists shared files under `root` with a digest of each. */
function digests(root) {
  const files = {};
  const walk = (path) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) return readdirSync(path).sort().forEach((name) => name !== ".DS_Store" && walk(join(path, name)));
    files[relative(root, path).replaceAll("\\", "/")] = createHash("sha256").update(readFileSync(path)).digest("hex");
  };
  SHARED.forEach((name) => walk(join(root, name)));
  return files;
}

function copy(from, to) {
  const wanted = digests(from);
  for (const file of Object.keys(digests(to))) if (!(file in wanted)) rmSync(join(to, file));
  for (const file of Object.keys(wanted)) {
    mkdirSync(dirname(join(to, file)), { recursive: true });
    cpSync(join(from, file), join(to, file));
  }
}

const record = join(there, RECORD);
if (action === "push") {
  const last = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : {};
  const [ours, theirs] = [digests(here), digests(there)];
  // A file that already matches ours needs nothing, however it got that way.
  const changed = [...new Set([...Object.keys(last), ...Object.keys(theirs)])].filter((f) => theirs[f] !== last[f] && theirs[f] !== ours[f]);
  if (changed.length) {
    console.error(`These changed in the public repository. Run "npm run public -- pull DIR" and merge them here first:\n${changed.join("\n")}`);
    process.exit(1);
  }
  copy(here, there);
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, `${JSON.stringify(ours, null, 2)}\n`);
} else {
  copy(there, here);
  console.log("Look at the difference with git diff, then run npm run skill.");
}
