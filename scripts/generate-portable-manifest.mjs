import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = String(pkg.version || '1.0.0');
const releaseDir = path.join(rootDir, 'release');
const candidateNames = [
  `LA-OBRERA-POS-Portable-${version}.exe`,
  `LA-Obrera-POS-Portable-${version}.exe`,
];
const portableFileName =
  candidateNames.find((name) => fs.existsSync(path.join(releaseDir, name))) || candidateNames[0];
const portableFilePath = path.join(releaseDir, portableFileName);

if (!fs.existsSync(portableFilePath)) {
  console.error(`No se encontró el binario portable esperado: ${portableFilePath}`);
  process.exit(1);
}

const fileBuf = fs.readFileSync(portableFilePath);
const sha512 = crypto.createHash('sha512').update(fileBuf).digest('base64');

const manifest = {
  version,
  file: portableFileName,
  sha512,
  size: fileBuf.length,
  releaseDate: new Date().toISOString(),
  releaseNotes: `Actualización automática v${version} de LA OBRERA Grill Asadero POS.`,
};

const outPath = path.join(releaseDir, 'portable-latest.json');
fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`Manifiesto portable generado: ${outPath} (v${version}, ${fileBuf.length} bytes)`);
