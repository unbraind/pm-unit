/** Independently instrument every emitted runtime module and release script. */
import { readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import instrumentLibrary from 'istanbul-lib-instrument';
import coverageLibrary from 'istanbul-lib-coverage';
import reportLibrary from 'istanbul-lib-report';
import reports from 'istanbul-reports';
import { releaseScripts, runtimeSources } from './inventory.ts';
import { npmEnvironment, testEnvironment } from './environment.ts';

const root = process.cwd();
const output = join(root, 'coverage');
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
const dimensions = ['statements', 'branches', 'functions', 'lines'] as const;
const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
  coverageGate: { thresholds: Record<string, number>; ignore: string[] };
};
if (dimensions.some(dimension => manifest.coverageGate.thresholds[dimension] !== 100) || manifest.coverageGate.ignore.length !== 0) {
  throw new Error('Coverage policy must require exactly 100 percent without ignores');
}
const runtime = runtimeSources().map(name => resolve('dist', name.replace(/\.ts$/, '.js')));
const emitted = readdirSync('dist', { recursive: true }).map(String)
  .filter(name => name.endsWith('.js')).map(name => resolve('dist', name));
if (emitted.length !== runtime.length || emitted.some(file => !runtime.includes(file))) {
  throw new Error('Emitted source inventory differs from the authored source tree; clean and rebuild');
}
const scripts = releaseScripts(root);
const files = [...runtime, ...scripts];
const instrumenter = instrumentLibrary.createInstrumenter({ esModules: true, produceSourceMap: false });
const modules = new Map<string, string>();
for (const file of files) {
  const code = readFileSync(file, 'utf8');
  if (/istanbul ignore|c8 ignore|v8 ignore/i.test(code)) throw new Error('Coverage ignores are forbidden');
  const js = file.endsWith('.ts') ? stripTypeScriptTypes(code) : code;
  modules.set(pathToFileURL(file).href, instrumenter.instrumentSync(js, file));
}

writeFileSync(join(output, 'modules.json'), JSON.stringify(Object.fromEntries(modules)));
writeFileSync(join(output, 'load.mjs'), `
import { readFileSync } from 'node:fs';
export const files = new Set(${JSON.stringify([...modules.keys()])});
let modules;
export function load(url, context, nextLoad) {
  if (!files.has(url)) return nextLoad(url, context);
  modules ??= JSON.parse(readFileSync(new URL('./modules.json', import.meta.url), 'utf8'));
  return { format: 'module', source: modules[url], shortCircuit: true };
}
`);
// The daily release runs on the oldest supported Node. In 22.19 any load hook of registerHooks breaks CommonJS packages
// such as ESLint. register works there, and it is deprecated from Node 26 on.
const preload = join(output, 'collect.mjs');
writeFileSync(preload, `
import { writeFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { files, load } from './load.mjs';
if (process.versions.node.startsWith('22.')) register('./load.mjs', import.meta.url);
else registerHooks({ load });
process.on('exit', () => {
  const counters = Object.entries(globalThis.__coverage__ ?? {});
  const own = counters.filter(([file]) => files.has(pathToFileURL(file).href));
  if (own.length > 0) writeFileSync(new URL('./raw-' + process.pid + '.json', import.meta.url), JSON.stringify(Object.fromEntries(own)));
});
`);
const env = testEnvironment(npmEnvironment(process.env));
env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(' ');
const tests = readdirSync('test').filter(name => name.endsWith('.test.ts')).map(name => `test/${name}`);
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=2', '--test-reporter=spec', ...tests], {
  cwd: root, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
});
if (result.error) throw result.error;
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
const count = result.stdout.match(/^(?:ℹ |# )tests (\d+)\s*$/m);
if (count === null || Number(count[1]) === 0 || /^(?:ℹ |# )(?:skipped|todo|cancelled) [1-9]/m.test(result.stdout)) {
  throw new Error('A complete nonzero unskipped test run is required');
}
if (result.status !== 0) throw new Error('Coverage tests failed');
const map = coverageLibrary.createCoverageMap({});
for (const file of readdirSync(output).filter(name => /^raw-.*\.json$/.test(name))) {
  map.merge(JSON.parse(readFileSync(join(output, file), 'utf8')));
}
const absent = files.filter(file => !map.files().includes(file));
if (absent.length) throw new Error(`Required sources are absent from the coverage report: ${absent.join(', ')}`);
const summary = map.getCoverageSummary().toJSON();
reports.create('json').execute(reportLibrary.createContext({ dir: output, coverageMap: map }));
reports.create('text').execute(reportLibrary.createContext({ dir: output, coverageMap: map }));
writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2));
if (dimensions.some(dimension => summary[dimension].total === 0 || summary[dimension].covered !== summary[dimension].total)) {
  throw new Error('Exactly 100 percent in every dimension is required');
}
console.log(`coverage-gate: ${runtime.length} emitted files and ${scripts.length} scripts; independent counters all covered`);
