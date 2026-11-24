// Read-only scan of every file version and commit message in a range of
// history, before publishing it: secret patterns, sensitive file names, and
// optional extra terms that must not appear (another client's name, a local
// path, a personal address).
//
// usage: node pos/tools/security/history-scan.cjs <repo> "<range>" [secretsFile]
//   range               e.g. "HEAD ^origin/main" (what a push would add)
//   secretsFile         optional, one known secret per line (e.g. a local test
//                       database password); reported if found anywhere
//   POS_SCAN_FORBIDDEN  optional, comma-separated terms that must not appear
// Prints paths and short object ids only, never the matched text.
const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");

const [repo, range, secretsFile] = process.argv.slice(2);
if (!repo || !range) {
  console.error('usage: node history-scan.cjs <repo> "<range>" [secretsFile]');
  process.exit(2);
}
const git = (args, opts = {}) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 30, ...opts });
const knownSecrets = secretsFile
  ? fs.readFileSync(secretsFile, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 6)
  : [];
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const forbidden = (process.env.POS_SCAN_FORBIDDEN || "")
  .split(",").map((t) => t.trim()).filter(Boolean)
  .map((t, i) => [`term_${i + 1}`, new RegExp(escapeRe(t), "i")]);

const objects = git(["rev-list", "--objects", ...range.split(" ")]).toString().trim().split("\n");
const paths = new Map();
for (const line of objects) {
  const i = line.indexOf(" ");
  if (i > 0) paths.set(line.slice(0, i), line.slice(i + 1));
}
const ids = [...paths.keys()];
const typed = git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: ids.join("\n") })
  .toString().trim().split("\n").map((l) => l.split(" "));
const blobs = typed.filter(([, t, s]) => t === "blob" && Number(s) < 5_000_000).map(([id]) => id);

const secret = {
  private_key: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  aws_key: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
  github_token: /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  slack_token: /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  openai_anthropic: /\bsk-(ant-)?[A-Za-z0-9_-]{24,}/,
  stripe_live: /\b(sk|rk)_live_[A-Za-z0-9]{16,}/,
  razorpay_key: /\brzp_(live|test)_[A-Za-z0-9]{10,}/,
  google_api_key: /\bAIza[0-9A-Za-z_-]{35}\b/,
  twilio: /\b(AC|SK)[0-9a-f]{32}\b/,
  jwt: /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/,
  db_url_with_password: /\b(postgres(ql)?|mysql|mongodb(\+srv)?):\/\/[^:@\/\s'"`]+:(?!<|\$|\{|\*|change|password|PASSWORD|pass@|pw@|secret@|xxx)[^@\s'"`]{4,}@/,
  assigned_secret: /\b(api[_-]?key|secret[_-]?key|auth[_-]?token|access[_-]?token|client[_-]?secret|webhook[_-]?secret|private[_-]?key)\b\s*[:=]\s*['"][A-Za-z0-9_\-\/+=]{16,}['"]/i,
};
const sensitiveName = /(^|\/)(\.env(\.[^/]*)?|id_rsa[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|sqlite3?|db|dump|bak)|credentials[^/]*\.json|service-?account[^/]*\.json|google-services\.json)$/i;

const hits = {};
const add = (k, id) => (hits[k] ??= new Set()).add(paths.get(id) + " @" + id.slice(0, 8));
for (const p of new Set(paths.values())) {
  if (sensitiveName.test(p) && !/\.example$|\.sample$|\.template$/.test(p)) (hits.sensitive_filename ??= new Set()).add(p);
}

const batch = spawnSync("git", ["-C", repo, "cat-file", "--batch"], { input: blobs.join("\n"), maxBuffer: 2 ** 31 }).stdout;
let pos = 0;
let scanned = 0;
while (pos < batch.length) {
  const nl = batch.indexOf(10, pos);
  const [id, , size] = batch.slice(pos, nl).toString().split(" ");
  const body = batch.slice(nl + 1, nl + 1 + Number(size));
  pos = nl + 1 + Number(size) + 1;
  if (body.includes(0)) continue; // binary
  scanned += 1;
  const s = body.toString("utf8");
  for (const [k, re] of Object.entries(secret)) if (re.test(s)) add(k, id);
  if (knownSecrets.some((k) => s.includes(k))) add("known_secret", id);
  for (const [k, re] of forbidden) if (re.test(s)) add("forbidden_" + k, id);
}
const msgs = git(["log", "--format=%H%x00%an <%ae>%x00%B%x01", ...range.split(" ")]).toString();
for (const m of msgs.split("\x01")) {
  const checks = [...forbidden, ["jwt", secret.jwt], ["private_key", secret.private_key]];
  for (const [k, re] of checks) if (re.test(m)) (hits["commit_" + k] ??= new Set()).add(m.trim().slice(0, 8));
  if (knownSecrets.some((k) => m.includes(k))) (hits.commit_known_secret ??= new Set()).add(m.trim().slice(0, 8));
}
console.log(`objects ${ids.length}, text blobs scanned ${scanned}, paths ${new Set(paths.values()).size}`);
for (const [k, v] of Object.entries(hits)) console.log(`${k}: ${v.size}\n  ` + [...v].slice(0, 12).join("\n  "));
if (!Object.keys(hits).length) console.log("no findings");
