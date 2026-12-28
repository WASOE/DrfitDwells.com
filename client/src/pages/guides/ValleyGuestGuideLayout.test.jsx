// @vitest-environment jsdom
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ValleyGuestGuideLayout from './ValleyGuestGuideLayout';
import winterPreparation from '@shared/valley/winterPreparation.json';

vi.mock('../../components/Seo', () => ({ default: () => null }));

afterEach(cleanup);

describe('ValleyGuestGuideLayout winter link', () => {
  it('links to the winter guide with the exact text, in the same tab', () => {
    render(
      <MemoryRouter initialEntries={['/guides/the-valley']}>
        <ValleyGuestGuideLayout navigateUrl="https://maps.example/parking" />
      </MemoryRouter>
    );
    const link = screen.getByRole('link', { name: 'Coming in winter? See how to prepare' });
    expect(link.getAttribute('href')).toBe(winterPreparation.guidePaths.en);
    expect(link.getAttribute('href')).toBe('/guides/valley-winter');
    expect(link.hasAttribute('target')).toBe(false);
    // Placed before the main actions (Navigate to parking).
    const navigate = screen.getByRole('link', { name: 'Navigate to parking' });
    expect(link.compareDocumentPosition(navigate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
