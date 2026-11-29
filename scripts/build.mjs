// The backend is emitted by tsc. GUI bundles are added when the optional extension sources are present.
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
// Keep dependency source labels stable when a linked worktree uses the checkout's existing node_modules.
const bundle = { bundle: true, preserveSymlinks: true };
if (existsSync('src/gui/panel.ts')) await build({ ...bundle, entryPoints: ['src/gui/panel.ts'], outfile: 'openchamber/panel/app.js', format: 'iife', target: 'es2022' });
if (existsSync('src/gui/service.ts')) await build({ ...bundle, entryPoints: ['src/gui/service.ts'], outfile: 'openchamber/service.cjs', platform: 'node', format: 'cjs', target: 'node22' });
