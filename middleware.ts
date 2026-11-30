import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { openbbCors } from '@/app/openbb/_lib/cors';
import { checkDataGatewayRateLimit } from '@/lib/ratelimit/data-gateway-rate-limit';
import { prefersMarkdown } from '@/lib/markdown-negotiation';
import { isPublicPage, MARKDOWN_HANDLER_PATH, markdownRoutePath } from '@/lib/public-content';

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // OpenBB Workspace adapter: API-key auth, not cookies. Answer CORS
  // preflight here so OPTIONS never waits on Supabase session refresh (a
  // timeout there looks like a CORS failure in pro.openbb.co / .dev).
  if (request.nextUrl.pathname.startsWith('/openbb')) {
    if (request.method === 'OPTIONS') {
      return new NextResponse(null, { status: 204, headers: openbbCors(request) });
    }
    return NextResponse.next({ request });
  }

  // Internal render route used by Playwright — skip Supabase session refresh.
  // Forward pathname as a request header so the root layout can detect this route.
  if (request.nextUrl.pathname.startsWith('/render-snapshot')) {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-pathname', request.nextUrl.pathname);
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // EODHD Exhibit B(g) safeguard: the soft-auth /api/data/* gateway has no
  // per-key limiter (it does not use withBilling), so throttle it per-IP to
  // prevent systematic scraping / dataset reconstruction. Service-key
  // (first-party) callers are exempt; fails open if Upstash is unavailable.
  if (request.nextUrl.pathname.startsWith('/api/data/')) {
    const rl = await checkDataGatewayRateLimit(request.headers);
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Rate limit exceeded' },
        {
          status: 429,
          headers: {
            'Retry-After': String(rl.retryAfterSec ?? 60),
            'X-RateLimit-Limit': String(rl.limit ?? ''),
          },
        },
      );
    }
  }

  // Supabase magic link falls back to site root when /auth/callback isn't in the allowlist.
  // Redirect /?code= to /get-key so the client component can exchange it (PKCE verifier is browser-side).
  // Every other query parameter is kept (gclid, utm_*, ref, lp): dropping them
  // here lost the attribution of exactly the sign-ups that took this path.
  const code = request.nextUrl.searchParams.get('code');
  if (code && request.nextUrl.pathname === '/') {
    const dest = new URL('/get-key', request.url);
    request.nextUrl.searchParams.forEach((value, key) => {
      if (key !== 'next') dest.searchParams.append(key, value);
    });
    return NextResponse.redirect(dest);
  }
  // Same fallback for a failed link: Supabase reports it as ?error=…&error_code=…
  // on the site root, which would otherwise render the home page with no message.
  if (
    request.nextUrl.pathname === '/' &&
    request.nextUrl.searchParams.has('error_code') &&
    request.nextUrl.searchParams.has('error')
  ) {
    const dest = new URL('/get-key', request.url);
    dest.searchParams.set('error', 'auth');
    dest.searchParams.set(
      'reason',
      request.nextUrl.searchParams.get('error_code') === 'otp_expired' ? 'expired' : 'failed',
    );
    return NextResponse.redirect(dest);
  }

  if (pathname === MARKDOWN_HANDLER_PATH || pathname.startsWith(`${MARKDOWN_HANDLER_PATH}/`)) {
    return new NextResponse(null, { status: 404 });
  }

  const explicitMarkdown = pathname.endsWith('.md');
  const publicPath = explicitMarkdown ? pathname.slice(0, -3) || '/' : pathname;
  const accountPath = publicPath === '/account' || publicPath.startsWith('/account/');
  if (accountPath && explicitMarkdown) return new NextResponse(null, { status: 404 });

  const varyByAccept = isPublicPage(publicPath) && (request.method === 'GET' || request.method === 'HEAD');

  if (varyByAccept && (explicitMarkdown || prefersMarkdown(request.headers.get('accept')))) {
    const destination = request.nextUrl.clone();
    destination.pathname = markdownRoutePath(publicPath);
    destination.search = '';
    return NextResponse.rewrite(destination, { headers: { Vary: 'Accept' } });
  }

  function continueRequest() {
    const response = NextResponse.next({ request });
    if (varyByAccept) response.headers.append('Vary', 'Accept');
    return response;
  }

  let supabaseResponse = continueRequest();

  function redirectToSignIn() {
    const dest = new URL('/get-key', request.url);
    dest.searchParams.set('next', `${pathname}${request.nextUrl.search}`);
    const response = NextResponse.redirect(dest, { headers: { 'Cache-Control': 'private, no-store' } });
    supabaseResponse.cookies.getAll().forEach((cookie) => response.cookies.set(cookie));
    return response;
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    return accountPath ? redirectToSignIn() : supabaseResponse;
  }

  const supabase = createServerClient(
    supabaseUrl,
    supabaseAnonKey,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = continueRequest();
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // Refresh session — do not remove
  const { data: { user } } = await supabase.auth.getUser();
  if (accountPath && !user) return redirectToSignIn();

  return supabaseResponse;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
