import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const beforeDir = process.argv[2] || path.join(__dirname, 'before');
const afterDir = process.argv[3] || path.join(__dirname, 'after');
const diffDir = process.argv[4] || path.join(__dirname, 'diff');

mkdirSync(diffDir, { recursive: true });

const files = ['1280x900.png', '375x812.png'];
let maxAe = 0;

for (const file of files) {
  const before = PNG.sync.read(readFileSync(path.join(beforeDir, file)));
  const after = PNG.sync.read(readFileSync(path.join(afterDir, file)));

  if (before.width !== after.width || before.height !== after.height) {
    throw new Error(`${file}: dimension mismatch ${before.width}x${before.height} vs ${after.width}x${after.height}`);
  }

  const diff = new PNG({ width: before.width, height: before.height });
  const ae = pixelmatch(before.data, after.data, diff.data, before.width, before.height, {
    threshold: 0.1
  });

  writeFileSync(path.join(diffDir, file.replace('.png', '-diff.png')), PNG.sync.write(diff));
  console.log(`${file}: AE=${ae}`);
  maxAe = Math.max(maxAe, ae);
}

console.log(`max AE=${maxAe}`);
process.exit(maxAe === 0 ? 0 : 1);
