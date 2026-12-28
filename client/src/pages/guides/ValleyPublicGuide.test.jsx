// @vitest-environment jsdom
import { render, screen, within, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ValleyPublicGuide from './ValleyPublicGuide';
import winterPreparation from '@shared/valley/winterPreparation.json';

vi.mock('../../components/Seo', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Valley winter preparation guide', () => {
  it('renders the bilingual advisory, dated shutdown and a working TOC anchor before the normal guide', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
    const { container } = render(<ValleyPublicGuide />);
    const section = container.querySelector('#winter-preparation');
    expect(section).not.toBeNull();
    expect(section.textContent).toContain(winterPreparation.en.items[0]);
    expect(section.textContent).toContain(winterPreparation.bg.items[0]);
    expect(section.textContent).toContain(winterPreparation.operationalUpdate.en);
    expect(section.querySelector('[lang="bg"]')).not.toBeNull();
    const toc = screen.getByRole('navigation', { name: 'Guide sections' });
    expect(within(toc).getByRole('link', { name: /Winter preparation/ }).getAttribute('href')).toBe('#winter-preparation');
    expect(container.querySelector('.valley-guest-guide__body > section').id).toBe('winter-preparation');
    expect(container.querySelector('#off-grid').textContent).toContain('During the freezing shutdown there is no running water');
    expect(container.textContent).toContain('PDFs are not a current-condition update');
  });

  it('keeps seasonal preparation visible outside the dated advisory season without presenting stale observations as current', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-07-01T10:00:00Z'));
    const { container } = render(<ValleyPublicGuide />);
    const section = container.querySelector('#winter-preparation');
    expect(section.textContent).toContain(winterPreparation.en.intro);
    expect(section.textContent).not.toContain(winterPreparation.operationalUpdate.en);
  });
});
