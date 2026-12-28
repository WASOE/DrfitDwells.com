// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { render, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ValleyWinterGuide from './ValleyWinterGuide';
import winterPreparation from '@shared/valley/winterPreparation.json';
import publicSeoRoutes from '../../data/publicSeoRoutes.json';

const seoProps = [];
vi.mock('../../components/Seo', () => ({
  default: (props) => {
    seoProps.push(props);
    return null;
  }
}));

afterEach(() => {
  cleanup();
  seoProps.length = 0;
});

function renderAt(pathname) {
  return render(
    <MemoryRouter initialEntries={[pathname]}>
      <Routes>
        <Route path="/guides/valley-winter" element={<ValleyWinterGuide />} />
        <Route path="/bg/guides/valley-winter" element={<ValleyWinterGuide />} />
      </Routes>
    </MemoryRouter>
  );
}

const TOPICS = ['water', 'washing', 'toilets', 'power', 'packing', 'last-2-5-km'];

describe('Valley winter guide for booked guests', () => {
  it.each([
    ['/guides/valley-winter', 'en', 'Winter at The Valley', 'Български'],
    ['/bg/guides/valley-winter', 'bg', 'Зимата в The Valley', 'English']
  ])('renders %s in one language with every topic and noindex', (pathname, language, title, otherLanguage) => {
    const { container, getByRole } = renderAt(pathname);
    expect(getByRole('heading', { level: 1 }).textContent).toBe(title);
    expect(container.firstChild.getAttribute('lang')).toBe(language);
    for (const id of TOPICS) expect(container.querySelector(`#${id}`)).not.toBeNull();
    const text = container.textContent;
    // Only the language-switch link is in the other language.
    const body = container.querySelector('.valley-guest-guide__body').textContent;
    if (language === 'en') expect(body).not.toMatch(/[\u0400-\u04ff]/);
    else expect(body).not.toMatch(/\b(the|and|water)\b/);
    expect(text).not.toMatch(/2026|operational update|актуална информация/i);
    expect(text).not.toMatch(/hot shower/i);
    expect(container.querySelector(`a[href="${winterPreparation.whatsappUrl}"]`)).not.toBeNull();
    expect(getByRole('link', { name: otherLanguage }).getAttribute('href')).toBe(
      winterPreparation.guidePaths[language === 'en' ? 'bg' : 'en']
    );
    expect(seoProps.at(-1)).toMatchObject({ noindex: true, canonicalPath: '/guides/valley-winter' });
  });

  it('is not in the SEO registry (sitemap and prerender) and only linked from post-booking pages', () => {
    expect(publicSeoRoutes.some((route) => route.path.includes('guides/valley-winter'))).toBe(false);
    const srcRoot = path.resolve(__dirname, '../..');
    const linking = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(jsx?|json)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
          const source = fs.readFileSync(full, 'utf8');
          if (source.includes('guides/valley-winter') || source.includes('winterPreparation')) {
            linking.push(path.relative(srcRoot, full));
          }
        }
      }
    };
    walk(srcRoot);
    expect(linking.sort()).toEqual([
      'App.jsx',
      'pages/ValleyGuide.jsx',
      // Secure booking-choice page (token link from the winter email only).
      'pages/WinterBookingChoices.jsx',
      'pages/guides/CabinPublicGuide.jsx',
      'pages/guides/PublicArrivalGuideTemplate.jsx',
      // Owner decision (28 Dec 2026): permanent winter button on /guides/the-valley.
      'pages/guides/ValleyGuestGuideLayout.jsx',
      'pages/guides/ValleyWinterGuide.jsx'
    ]);
  });
});
