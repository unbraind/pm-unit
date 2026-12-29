import { readdirSync } from 'node:fs';
import { join } from 'node:path';
/** Inventory every authored runtime module, including future nested source directories. */
export function runtimeSources(root = process.cwd()): string[] {
  return ['index.ts', ...readdirSync(join(root, 'src'),{recursive:true}).map(String).filter(name=>name.endsWith('.ts')&&!name.endsWith('.d.ts')).map(name=>`src/${name}`)];
}

/** Inventory every release script before the gate instruments the test processes. */
export function releaseScripts(root = process.cwd()): string[] {
  return readdirSync(join(root, 'scripts'), { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name))
    // The runner creates the instrumentation before the measured processes start.
    .filter(file => file !== join(root, 'scripts', 'coverage-gate.ts'));
}
