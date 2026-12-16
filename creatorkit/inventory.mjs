// Run with Node from any directory. Only stdout receives the report.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trimEnd();
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const files = new Set(git('ls-files', '-z').split('\0').filter(Boolean));
const audit = new Set([...read('creatorkit/Upstream-Audit.md').matchAll(/\/blob\/main\/([^#)\s]+)/g)].map(m => decodeURIComponent(m[1])));
const missing = [...audit].filter(path => !files.has(path));
const sections = new Map();
function add(section, path, detail) {
  if (!sections.has(section)) sections.set(section, []);
  sections.get(section).push('- `' + path + '` ' + detail);
}
const signals = {
  route: /@(Controller|Get|Post|Patch|Put|Delete|SubscribeMessage)\s*\(/,
  policy: /@CheckPolicies|checkMcpAccess/,
  member: /@RequirePermission|@UseGuards|checkAuth\(|require(Read|Write)\(/,
  budget: /checkBudget\(|BudgetGuard|AiGuardMiddleware/,
  model: /generate(Text|Object|Image|Video)|stream(Text|Object)|create(Language|Langchain)Model|\.invoke\(|\.stream\(|\.doGenerate|\.doStream|chat\.completions|responses\.create|AiModelProvider|OpenaiService|AgentGraphService/i,
  vectors: /embed(ding|Many|Text|Query|Documents|\()|RagService|BrandMemory|enqueueIndexJob|_computeEmbeddings/i,
  validation: /listModels|validateCredentials|testConnection|testProvider|validateProvider/,
  jobs: /cron:|createFunction\(|@Cron\(/,
  media: /generateMedia|runStudio|submitJob|startJob|runPrediction|createPrediction/,
};
for (const path of files) {
  if (!/\.[cm]?[jt]sx?$/.test(path) || path.startsWith('creatorkit/')) continue;
  const lines = read(path).split('\n');
  const hits = re => lines.flatMap((line,i) => re.test(line) ? [i+1] : []);
  for (const name of ['billingEnabled','SELF_HOST_PLAN']) {
    const found = hits(new RegExp(name));
    if (found.length) add(name, path, found.join(', '));
  }
  if (/(__tests__|\.(spec|test)\.|\/testing\/)/.test(path)) continue;
  const matches = Object.entries(signals).flatMap(([key,re]) => {
    const numbers = hits(re);
    return numbers.length ? [key + ' ' + numbers.join(',')] : [];
  });
  const area = [
    ['HTTP and sockets', /\.(controller|gateway)\.ts$/],
    ['Frontend', /^apps\/frontend\/.*(ai[-./]|copilot|agent|generator|studio|rag[./]|insight|media|brief|chat|hooks\/use)/i],
    ['Workers', /\/inngest\/(functions|activities)\//],
    ['Tools and agents', /\/(chat|agent|ai-designer)\//],
    ['Provider adapters', /\/(ai|media)\.adapter\.ts$/],
    ['AI and media services', /\/(ai|openai|media)\//],
  ].find(([, re]) => re.test(path));
  if (area || matches.some(m => !/^(route|member|policy) /.test(m))) {
    add(area?.[0] ?? 'Other call sites', path, matches.join(' · ') || 'Trace caller');
  }
}
console.log(read('creatorkit/guards.md').trim());
console.log('\nScanned working files at ' + git('rev-parse','HEAD') + '. Audit links checked ' + audit.size + '. Missing paths ' + (missing.join(', ') || 'none') + '.');
for (const [name, rows] of [...sections].sort(([a],[b]) => a.localeCompare(b,'en'))) {
  console.log('\n## ' + name + '\n\n' + rows.join('\n'));
}
