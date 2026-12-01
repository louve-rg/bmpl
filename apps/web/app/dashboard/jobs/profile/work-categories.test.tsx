// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// "Kinds of work I'm willing to do": self-declared, replace-the-whole-set.
const getProfile = vi.fn();
const categories = vi.fn();
const setWorkCategories = vi.fn();
vi.mock('../../../../lib/jobs', () => ({
  jobsApi: {
    getProfile: () => getProfile(),
    categories: () => categories(),
    setWorkCategories: (ids: string[]) => setWorkCategories(ids),
  },
}));

import JobSeekerProfilePage from './page';

const CATS = [
  { id: 'c1', name: 'Construction', slug: 'construction' },
  { id: 'c2', name: 'Hospitality', slug: 'hospitality' },
  { id: 'c3', name: 'Farming', slug: 'farming' },
];
const ref = (c: (typeof CATS)[number]) => ({ jobCategory: c });
const profile = (workCategories: unknown[]) =>
  ({
    id: 'p1',
    preferredName: 'Ana',
    visibility: 'PRIVATE',
    skills: [],
    education: [],
    certifications: [],
    experience: [],
    languages: [],
    resumes: [],
    workCategories,
  }) as Record<string, unknown>;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  getProfile.mockReset();
  categories.mockReset();
  setWorkCategories.mockReset();
  root = null;
  container = null;
});

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<JobSeekerProfilePage />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

const chip = (c: HTMLElement, name: string) =>
  Array.from(c.querySelectorAll('label')).find((l) => l.textContent === name)!.querySelector('input')!;
const saveBtn = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.includes('Save kinds of work'))!;
async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('job profile: kinds of work', () => {
  it('loading: shows a loading line while the category list is pending', async () => {
    getProfile.mockResolvedValue(profile([]));
    categories.mockReturnValue(new Promise(() => {}));
    const c = await render();
    expect(c.textContent).toContain('Loading kinds of work');
  });

  it('empty: says in words that nothing is chosen yet, and lists the endpoint categories', async () => {
    getProfile.mockResolvedValue(profile([]));
    categories.mockResolvedValue(CATS);
    const c = await render();
    expect(c.textContent).toContain('You haven’t chosen any kinds of work yet');
    for (const cat of CATS) expect(c.textContent).toContain(cat.name);
  });

  it('wording: self-declared, never implies verification, qualification or licensing', async () => {
    getProfile.mockResolvedValue(profile([ref(CATS[0]!)]));
    categories.mockResolvedValue(CATS);
    const c = await render();
    const text = c.textContent ?? '';
    expect(text).toContain('The kinds of work you say you are willing to do');
    expect(text).toContain('BML does not check it');
    expect(text.toLowerCase()).not.toContain('verified');
    expect(text.toLowerCase()).not.toContain('endorse');
    expect(text.toLowerCase()).not.toContain('qualified for');
    expect(text.toLowerCase()).not.toContain('certified in');
  });

  it('sends the COMPLETE set, not a delta: one saved + one added => both ids', async () => {
    getProfile.mockResolvedValue(profile([ref(CATS[0]!)]));
    categories.mockResolvedValue(CATS);
    setWorkCategories.mockResolvedValue({});
    const c = await render();
    expect(chip(c, 'Construction').checked).toBe(true);
    await click(chip(c, 'Hospitality'));
    await click(saveBtn(c));
    expect(setWorkCategories).toHaveBeenCalledTimes(1);
    expect([...setWorkCategories.mock.calls[0]![0]].sort()).toEqual(['c1', 'c2']);
    expect(c.textContent).toContain('Kinds of work saved.');
  });

  it('de-selecting everything and saving sends [] (clears), not a no-op', async () => {
    getProfile.mockResolvedValue(profile([ref(CATS[0]!), ref(CATS[1]!)]));
    categories.mockResolvedValue(CATS);
    setWorkCategories.mockResolvedValue({});
    const c = await render();
    await click(chip(c, 'Construction'));
    await click(chip(c, 'Hospitality'));
    await click(saveBtn(c));
    expect(setWorkCategories).toHaveBeenCalledWith([]);
    expect(c.textContent).toContain('Kinds of work cleared.');
  });

  it('error: the 400 "Unknown or hidden category id" becomes an actionable message', async () => {
    getProfile.mockResolvedValue(profile([]));
    categories.mockResolvedValue(CATS);
    setWorkCategories.mockRejectedValue({ message: 'Unknown or hidden category id' });
    const c = await render();
    await click(chip(c, 'Farming'));
    await click(saveBtn(c));
    expect(c.textContent).toContain('no longer available');
    expect(c.textContent).toContain('Nothing was changed');
  });

  it('error: a failed category list shows the error instead of chips', async () => {
    getProfile.mockResolvedValue(profile([]));
    categories.mockRejectedValue({ message: 'Server down' });
    const c = await render();
    expect(c.textContent).toContain('Server down');
    expect(saveBtn(c) as unknown).toBeUndefined();
  });

  it('a saved category that is no longer in the visible list stays shown and removable', async () => {
    const hidden = { id: 'c9', name: 'Retired work', slug: 'retired' };
    getProfile.mockResolvedValue(profile([ref(hidden)]));
    categories.mockResolvedValue(CATS);
    setWorkCategories.mockResolvedValue({});
    const c = await render();
    expect(chip(c, 'Retired work').checked).toBe(true);
    await click(chip(c, 'Retired work'));
    await click(saveBtn(c));
    expect(setWorkCategories).toHaveBeenCalledWith([]);
  });
});
