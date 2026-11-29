import DashboardLayout from '../dashboard/layout';

/**
 * WS-D: My Orders is a BASE nav item every role sees. It lives outside
 * /dashboard (URL unchanged, so existing links keep working) but must keep the
 * signed-in user's own sidebar, so it renders inside the same dashboard shell.
 */
export const dynamic = 'force-dynamic';

export default DashboardLayout;
