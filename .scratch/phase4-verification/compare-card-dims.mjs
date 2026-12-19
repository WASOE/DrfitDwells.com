import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2] || __dirname;

function box(file) {
  const img = PNG.sync.read(readFileSync(path.join(dir, file)));
  return { width: img.width, height: img.height };
}

const valley = box('valley-1280x800-card.png');
const retreat = box('retreat-1280x800-card.png');
console.log('valley card', valley);
console.log('retreat card', retreat);
console.log('dimension match', valley.width === retreat.width && valley.height === retreat.height);

if (valley.width === retreat.width && valley.height === retreat.height) {
  const a = PNG.sync.read(readFileSync(path.join(dir, 'valley-1280x800-card.png')));
  const b = PNG.sync.read(readFileSync(path.join(dir, 'retreat-1280x800-card.png')));
  const diff = new PNG({ width: a.width, height: a.height });
  const ae = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
  console.log(`card chrome AE=${ae} (content differs by design)`);
}
