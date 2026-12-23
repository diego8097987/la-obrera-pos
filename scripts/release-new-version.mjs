import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkgPath = path.join(rootDir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

const bumpKind = (process.argv[2] || 'patch').toLowerCase();
const [maj, min, pat] = String(pkg.version || '1.0.0')
  .split('.')
  .map((n) => Number.parseInt(n, 10) || 0);

const nextVersion =
  bumpKind === 'major'
    ? `${maj + 1}.0.0`
    : bumpKind === 'minor'
      ? `${maj}.${min + 1}.0`
      : `${maj}.${min}.${pat + 1}`;

pkg.version = nextVersion;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
console.log(`Versión actualizada a v${nextVersion}. Compilando instalador y portable...`);

execSync('npm run dist:win:all', { cwd: rootDir, stdio: 'inherit' });
console.log(`Release v${nextVersion} generado exitosamente en release/.`);
