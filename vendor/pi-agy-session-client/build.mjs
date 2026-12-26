// Optionally use an existing Pi release's declarations for an offline build.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const modules = resolve(process.env.PI_MODULES || 'node_modules');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/tsconfig.json', JSON.stringify({
  compilerOptions: {
    target: 'ES2023', module: 'NodeNext', strict: true, noEmitOnError: true,
    skipLibCheck: true, declaration: true, rootDir: '../src', outDir: '.',
    typeRoots: [`${modules}/@types`], types: ['node'],
    paths: { '@earendil-works/pi-coding-agent': [`${modules}/@earendil-works/pi-coding-agent/dist/index.d.ts`] }
  }, include: ['../src/*.ts'], exclude: []
}));
const result = spawnSync('tsc', ['-p', 'dist/tsconfig.json'], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
