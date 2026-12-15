/* =====================================================================
   build-docs.mjs — regenerate the docs page.

   Runs the real test suite and injects the real output into
   docs/index.html between the REPORT markers, so the docs can never
   claim something the tests do not prove.
   ===================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INDEX = path.join(ROOT, 'docs', 'index.html');

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&#38;')
    .replace(/</g, '&#60;')
    .replace(/>/g, '&#62;');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: process.env });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('close', (code) => resolve({ code, output }));
  });
}

const testDir = path.join(ROOT, 'test');
const files = fs
  .readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

const result = await run(['--test', '--test-reporter=tap', ...files]);

if (result.code !== 0) {
  console.error('the test suite did not pass — the docs were not updated');
  console.error(result.output);
  process.exit(1);
}

/* count the tests from the TAP summary */
const tests = Number((result.output.match(/^# tests (\d+)$/m) || [])[1] || 0);
const pass = Number((result.output.match(/^# pass (\d+)$/m) || [])[1] || 0);
const fail = Number((result.output.match(/^# fail (\d+)$/m) || [])[1] || 0);

/* keep the summary and the failures out of the embedded block, keep the names */
const lines = result.output.split('\n');
const clean = lines
  .filter((line) => !/^# (Subtest|  ---|  \.\.\.|duration_ms)/.test(line))
  .filter((line) => !/^ok \d+ - /.test(line));

const summary = [
  '# tapeline test suite',
  '# ' + pass + ' passing, ' + fail + ' failing, ' + tests + ' tests total',
  '# run with: npm test'
];

const body = summary.concat(clean).join('\n').replace(/\n{3,}/g, '\n\n').trim();

const source = fs.readFileSync(INDEX, 'utf8');
const start = source.indexOf('<!-- REPORT:START -->');
const end = source.indexOf('<!-- REPORT:END -->');

if (start === -1 || end === -1) {
  console.error('docs/index.html is missing the REPORT markers');
  process.exit(1);
}

const head = source.slice(0, start + '<!-- REPORT:START -->'.length);
const tail = source.slice(end);

fs.writeFileSync(INDEX, head + '\n' + esc(body) + '\n' + tail);
fs.writeFileSync(
  path.join(ROOT, 'docs', 'report.json'),
  JSON.stringify(
    { tests, pass, fail, suites: files.length, generatedAt: new Date().toISOString() },
    null,
    2
  ) + '\n'
);

console.log('docs updated — ' + pass + '/' + tests + ' tests passing, embedded in docs/index.html');
