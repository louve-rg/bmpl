import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

let cart: unknown = null;
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useFocusEffect: () => {},
}));
vi.mock('../lib/api', () => ({
  mobileApi: { get: async () => cart, post: async () => ({}), patch: async () => ({}), delete: async () => ({}) },
}));

import CartScreen from '../app/cart';

const line = { id: 'l1', productId: 'p1', variantId: null, title: 'Mango', slug: 'mango', variantTitle: null, variantLabel: null, imageUrl: null, currency: 'BZD', quantity: 2, unitPriceMinor: 500, unitPriceMinorSnapshot: 500, priceChanged: false, lineSubtotalMinor: 1000, available: 10, issues: [], purchasable: true };
const full = { id: 'c1', currency: 'BZD', itemCount: 2, distinctItemCount: 1, subtotalMinor: 1000, hasPriceChanges: false, hasUnavailableItems: false, vendors: [{ vendorProfileId: 'v1', businessName: 'Fruit Co', storeStatus: 'OPEN', subtotalMinor: 1000, itemCount: 2, items: [line] }] };

beforeEach(() => cleanup());

describe('cart screen', () => {
  it('tells the person where to complete the purchase, instead of ending at a subtotal', async () => {
    cart = full;
    render(<CartScreen />);
    await screen.findByText('Subtotal');
    expect(screen.getByText(/Checkout is not in the app yet\. You can complete this purchase on the BML website for now\./)).toBeTruthy();
  });
  it('an empty cart shows its own state, not the checkout notice', async () => {
    cart = { ...full, distinctItemCount: 0, itemCount: 0, vendors: [] };
    render(<CartScreen />);
    await screen.findByText('Your cart is empty');
    expect(screen.queryByText(/Checkout is not in the app yet/)).toBeNull();
  });
});
