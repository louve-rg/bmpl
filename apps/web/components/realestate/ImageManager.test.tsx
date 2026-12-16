// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageManager } from './ImageManager';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let el: HTMLDivElement;
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});

async function mount(status: string) {
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  const listing = { id: 'p1', status, images: [] };
  await act(async () =>
    root.render(
      <ImageManager
        lister={{} as never}
        listing={listing as never}
        onChanged={vi.fn()}
      />,
    ),
  );
}

/** MDF-22: adding a photo to a live listing sends it back to review; say so before the owner does it. */
describe('ImageManager — review warning on a live listing', () => {
  it.each(['PUBLISHED', 'UNDER_OFFER'])('warns on %s', async (s) => {
    await mount(s);
    expect(el.textContent).toContain('Adding a photo sends this listing back for review');
  });
  it.each(['DRAFT', 'SUBMITTED', 'WITHDRAWN'])('says nothing on %s', async (s) => {
    await mount(s);
    expect(el.textContent).not.toContain('sends this listing back for review');
  });
});
