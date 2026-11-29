import type { Metadata } from 'next';
import DashboardLayout from '../dashboard/layout';

export const metadata: Metadata = {
  title: 'Wishlist',
  description: 'Items you’ve saved to buy later on Belize Marketplace & Logistics.',
};

/**
 * WS-D: Wishlist is a BASE nav item every role sees. It lives outside
 * /dashboard (URL unchanged) but must keep the signed-in user's own sidebar,
 * so it renders inside the same dashboard shell.
 */
export const dynamic = 'force-dynamic';

export default DashboardLayout;
