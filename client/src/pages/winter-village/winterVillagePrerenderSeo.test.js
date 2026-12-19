import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINTER_VILLAGE_SEO } from './winterVillageConfig';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distHtmlPath = path.resolve(__dirname, '../../../dist/winter-village/index.html');

function decodeBasicEntities(value) {
  return String(value)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

describe('Winter Village prerendered SEO HTML', () => {
  it('embeds Winter Village title, description, canonical and Open Graph tags in built HTML', () => {
    if (!fs.existsSync(distHtmlPath)) {
      throw new Error(
        `Missing prerendered file: ${distHtmlPath}. Run a full client build with prerender enabled.`
      );
    }

    const html = fs.readFileSync(distHtmlPath, 'utf8');
    const decoded = decodeBasicEntities(html);

    expect(decoded).toContain(`<title>${WINTER_VILLAGE_SEO.title}</title>`);
    expect(decoded).toContain(WINTER_VILLAGE_SEO.description);
    expect(decoded).toMatch(/rel="canonical"[^>]*winter-village/i);
    expect(decoded).toContain(WINTER_VILLAGE_SEO.ogTitle);
    expect(decoded).toContain(WINTER_VILLAGE_SEO.ogDescription);
    expect(decoded).not.toContain('Drift & Dwells - Book Your Eco-Retreat');
  });
});
