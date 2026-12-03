import path from 'path';
import { fileURLToPath } from 'url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionRoot = path.resolve(__dirname, '..');

await esbuild.build({
  entryPoints: [path.join(extensionRoot, 'src', 'extension.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(extensionRoot, 'dist', 'extension.js'),
  external: ['vscode'],
  sourcemap: true
});

console.log('[employee-agents-extension] Built dist/extension.js');
