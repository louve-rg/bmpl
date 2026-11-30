'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { BrandLockup } from './Logo';
import { NotificationBell } from './notifications/NotificationBell';
import { AnnouncementBanner } from './AnnouncementBanner';
import { ADMIN_NAV, isMenuEntryVisible } from '../lib/admin-menu';

/** Everything that can hold focus inside the drawer panel. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isActive(pathname: string, href: string): boolean {
  return href === '/dashboard' ? pathname === '/dashboard' : pathname.startsWith(href);
}

/**
 * The navigation itself, rendered identically by the desktop sidebar and the
 * mobile drawer so there is one nav, not two that drift apart. `onNavigate` lets
 * the drawer close itself on a tap.
 */
function AdminNav({ pathname, held, onNavigate }: { pathname: string; held: string[] | null; onNavigate?: () => void }) {
  return (
    <nav className="flex flex-col gap-0.5" aria-label="Admin">
      {ADMIN_NAV.filter((item) => isMenuEntryVisible(item, held)).map((item) => {
        const active = isActive(pathname, item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            aria-current={active ? 'page' : undefined}
            className="bmpl-nav-item group"
          >
            <span className="h-4 w-0.5 shrink-0 rounded-full bg-current opacity-0 transition group-aria-[current=page]:opacity-100" aria-hidden />
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0" aria-hidden>
              <path d={item.icon} />
            </svg>
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

function SignOutButton({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} className="bmpl-nav-item w-full text-left text-red-300 hover:text-red-200">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0" aria-hidden>
        <path d="M15 12H4m0 0 4-4m-4 4 4 4M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5" />
      </svg>
      Sign out
    </button>
  );
}

export function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // The viewer's admin grants (/me adminPermissions); null until known, or if /me fails, in which case the whole menu shows.
  const [held, setHeld] = useState<string[] | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    let live = true;
    api
      .get<{ adminPermissions?: string[] | null }>('/me')
      .then((me) => { if (live && Array.isArray(me.adminPermissions)) setHeld(me.adminPermissions); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  async function logout() {
    try {
      await api.post('/auth/logout');
    } finally {
      router.push('/login');
    }
  }

  // Any navigation closes the drawer — including a browser back/forward.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Lock background scroll while the drawer is open; restore what was there.
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);

  // Move focus into the panel on open, and back to the hamburger on close.
  useEffect(() => {
    if (!open) return;
    const first = panelRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    return () => triggerRef.current?.focus();
  }, [open]);

  // Escape closes; Tab is trapped inside the panel.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const nodes = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (!nodes || nodes.length === 0) return;
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      const activeEl = document.activeElement;
      if (e.shiftKey && (activeEl === first || !panelRef.current?.contains(activeEl))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && activeEl === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  return (
    // overflow-x-hidden so a wide table inside a page never makes the whole
    // console scroll sideways on a phone.
    // data-theme="glass" + .bml-mural: the Liquid Glass redesign's scope
    // boundary (stage 1 -- tokens only; this shell's own chrome is
    // restyled in stage 2). /login stays outside this component and
    // keeps the existing light theme untouched.
    <div data-theme="glass" className="min-h-screen overflow-x-hidden bml-mural md:flex">
      {/* Desktop sidebar. Hidden below md — on a phone the drawer carries it,
          rather than the full nav stacking above every screen's content.

          Layout fix: the previous version had NO scroll mechanism at all on
          this `<aside>` (no overflow-y-auto anywhere in it or an ancestor) --
          worse than MDF-319's "scroll-reachable but non-obvious", this was
          UNREACHABLE by any input method once the 24-item nav plus brand
          plus Sign out exceeded the viewport height (measures to roughly
          1060-1100px of content against ~860px available at a 900px-tall
          window: the last several nav items and Sign out simply didn't
          render on screen and had nothing to scroll to). Same cure as
          apps/web/Sidebar.tsx: brand header and the Sign out footer are
          `shrink-0` outside the scrolling region; only the nav list itself
          (`flex-1 overflow-y-auto`) scrolls. */}
      <aside className="glass-chrome hidden p-4 md:flex md:h-screen md:w-64 md:shrink-0 md:flex-col md:p-5">
        <Link href="/dashboard" className="shrink-0 px-1 pb-5 pt-1">
          <BrandLockup />
        </Link>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <AdminNav pathname={pathname} held={held} />
        </div>
        <div className="bmpl-nav-footer shrink-0 pt-4">
          <SignOutButton onClick={logout} />
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <AnnouncementBanner />
        <header
          className="glass-chrome sticky top-0 z-30 flex items-center gap-2 px-4 py-2.5 md:justify-end md:px-8"
          style={{ paddingTop: 'max(0.625rem, env(safe-area-inset-top))' }}
        >
          {/* Phone/tablet: hamburger + brand, both hidden from md up where the
              sidebar carries them. */}
          <button
            ref={triggerRef}
            type="button"
            onClick={() => setOpen(true)}
            aria-expanded={open}
            aria-controls="admin-mobile-nav"
            aria-label="Open navigation menu"
            className="inline-flex h-11 w-11 items-center justify-center rounded-bmpl-md text-[color:var(--bmpl-text-muted)] transition hover:bg-white/10 hover:text-[color:var(--bmpl-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-belize-accent md:hidden"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-5 w-5" aria-hidden>
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          </button>
          <Link href="/dashboard" className="rounded-bmpl-md bg-belize-navy px-2 py-1.5 md:hidden">
            <BrandLockup />
          </Link>
          <div className="ml-auto flex items-center">
            <NotificationBell />
          </div>
        </header>
        <div className="min-w-0 flex-1 p-5 md:p-8">{children}</div>
      </main>

      {open && (
        <div className="fixed inset-0 z-50 md:hidden">
          {/* Scrim: clicking closes; not a control, so hidden from assistive tech. */}
          <div className="absolute inset-0 bg-belize-navy/40" onClick={close} aria-hidden />

          <div
            ref={panelRef}
            id="admin-mobile-nav"
            role="dialog"
            aria-modal="true"
            aria-label="Admin navigation"
            // .bmpl-overlay, not .glass-chrome: same reasoning as
            // apps/web's mobile drawer -- a modal panel over the whole
            // page needs to read as solid, not just ambient-chrome
            // translucent (confirmed as a real bleed-through defect on a
            // screenshot of web's equivalent drawer before this fix).
            className="bmpl-overlay absolute inset-y-0 left-0 flex w-[min(18rem,85vw)] max-w-full flex-col overscroll-contain"
            style={{
              paddingTop: 'env(safe-area-inset-top)',
              paddingBottom: 'env(safe-area-inset-bottom)',
              paddingLeft: 'env(safe-area-inset-left)',
            }}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 p-4 pb-2">
              <Link href="/dashboard" onClick={close}>
                <BrandLockup />
              </Link>
              <button
                type="button"
                onClick={close}
                aria-label="Close navigation menu"
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-bmpl-md text-[color:var(--bmpl-text-muted)] transition hover:bg-white/10 hover:text-[color:var(--bmpl-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-belize-accent"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-5 w-5" aria-hidden>
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4">
              <AdminNav pathname={pathname} held={held} onNavigate={close} />
            </div>
            <div className="bmpl-nav-footer shrink-0 p-4 pt-3">
              <SignOutButton onClick={logout} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
