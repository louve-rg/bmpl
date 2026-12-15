import { cookies } from 'next/headers';
import { apiBase } from '../../lib/server-api';
import { reportedCommit } from '../../lib/build-commit';

/**
 * MDF-8: one structured server log line per crash, so a user's report ("Reference:
 * 2748219") can be matched to the stack Next already logged under that digest.
 * Anonymous and unauthenticated on purpose, so everything from the browser is
 * bounded, and the user id comes from the API, never from the request body.
 */
export async function POST(req: Request): Promise<Response> {
  const text = await req.text();
  if (text.length > 2000) return new Response(null, { status: 400 });
  let body: { digest?: unknown; route?: unknown } | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* falls through to the 400 */
  }
  const route = safeRoute(body?.route);
  if (!route) return new Response(null, { status: 400 });
  const digest = typeof body?.digest === 'string' && /^[\w-]{1,64}$/.test(body.digest) ? body.digest : null;

  console.error(
    JSON.stringify({
      event: 'web_crash',
      digest,
      route,
      release: reportedCommit(process.env.BMPL_BUILD_COMMIT),
      timestamp: new Date().toISOString(),
      userId: await signedInUserId(),
    }),
  );
  return new Response(null, { status: 204 });
}

/** Path only: query strings carry reset and invite tokens, and /track/ carries one in the path. */
function safeRoute(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const path = raw.split(/[?#]/)[0]!;
  if (!/^\/[\x21-\x7e]{0,199}$/.test(path)) return null;
  return path.replace(/^\/track\/[^/]+/, '/track/[token]');
}

async function signedInUserId(): Promise<string | null> {
  try {
    const res = await fetch(`${apiBase(process.env.NEXT_PUBLIC_API_URL)}/api/me`, {
      headers: { cookie: cookies().toString() },
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const me = (await res.json()) as { id?: unknown };
    return typeof me.id === 'string' ? me.id : null;
  } catch {
    return null;
  }
}
