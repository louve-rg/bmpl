import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { DeliveryTracking } from './delivery-tracking';

vi.mock('expo-router', () => ({ useFocusEffect: () => {} }));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async () => ({
      id: 'd1', status: 'PENDING_ASSIGNMENT', statusLabel: 'Awaiting driver', stage: null, stageLabel: null,
      driver: null, vehicle: null, estimate: null,
      timeline: [{ event: 'x', toStatus: 'DELIVERED', actorRole: null, note: null, createdAt: '2026-01-01T00:00:00Z' }],
    }),
  },
}));

describe('DeliveryTracking screen', () => {
  it('shows the API status label, not what the timeline says', async () => {
    render(<DeliveryTracking deliveryId="d1" />);
    await waitFor(() => expect(screen.getByText('Awaiting driver')).toBeTruthy());
  });
});
