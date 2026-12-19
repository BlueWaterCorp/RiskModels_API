import Link from "next/link";
import Script from "next/script";
import { STARTER_CREDIT_USD } from "@/lib/agent/billing-terms";
import { TURNSTILE_SCRIPT_URL } from "@/lib/auth/captcha";
import { AUTHORIZE_PARAMS, signInPathFor } from "@/lib/oauth/authorize-return";

const LOGIN_ERRORS: Record<string, string> = {
  rate: "Too many sign-in attempts. Wait a few minutes and try again.",
  captcha: "The verification check did not complete. Wait for it to finish, then sign in again.",
};

const FIELD =
  "w-full rounded-sm border border-[var(--rm-rule)] bg-[var(--rm-plate)] px-3 py-2.5 text-sm text-[var(--rm-ink)]";

/**
 * Signed-out view of /oauth/authorize: password sign-in beside account creation.
 * Server-rendered; the password form works without JavaScript. On phones the
 * account panel comes first, because most connector visitors are new.
 */
export function SignInPanels({
  params,
  loginError,
  turnstileKey,
}: {
  params: Record<string, string | string[] | undefined>;
  loginError?: string;
  turnstileKey?: string | null;
}) {
  const accountHref = signInPathFor(params);
  return (
    <main className="min-h-[70vh] flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-4xl">
        <p className="rm-label">Connect to RiskModels</p>
        <div className="mt-3 grid overflow-hidden rounded-sm border border-[var(--rm-navy)] md:grid-cols-2">
          <section aria-labelledby="oauth-signin-title" className="bg-[var(--rm-plate)] p-6 sm:p-8">
            <h1 id="oauth-signin-title" className="rm-h2">
              Sign in
            </h1>
            <p className="mt-2 text-sm text-[var(--rm-muted)]">For accounts with a password.</p>
            {loginError ? (
              <p className="mt-4 text-sm text-[var(--rm-bad)]" role="alert" data-testid="oauth-login-error">
                {LOGIN_ERRORS[loginError] ?? "That email or password did not match."}
              </p>
            ) : null}
            <form method="POST" action="/api/oauth/authorize/password" className="mt-5 space-y-4">
              {AUTHORIZE_PARAMS.map((k) => {
                const raw = params[k];
                const v = Array.isArray(raw) ? raw[0] : raw;
                return v ? <input key={k} type="hidden" name={k} value={v} /> : null;
              })}
              <div>
                <label htmlFor="oauth-email" className="mb-1.5 block text-sm font-medium text-[var(--rm-ink)]">
                  Email
                </label>
                <input id="oauth-email" name="email" type="email" required autoComplete="username" className={FIELD} />
              </div>
              <div>
                <label htmlFor="oauth-password" className="mb-1.5 block text-sm font-medium text-[var(--rm-ink)]">
                  Password
                </label>
                <input
                  id="oauth-password"
                  name="password"
                  type="password"
                  required
                  autoComplete="current-password"
                  className={FIELD}
                />
              </div>
              {turnstileKey ? (
                <>
                  {/* Implicit rendering: Turnstile adds a hidden cf-turnstile-response field to this form. */}
                  <div
                    className="cf-turnstile"
                    data-sitekey={turnstileKey}
                    data-theme="light"
                    data-testid="turnstile-widget"
                  />
                  <Script src={TURNSTILE_SCRIPT_URL} strategy="afterInteractive" />
                </>
              ) : null}
              <button type="submit" className="rm-btn-ghost w-full">
                Sign in
              </button>
            </form>
            <p className="mt-4 text-sm text-[var(--rm-muted)]">
              No password?{" "}
              <Link href={accountHref} className="rm-link">
                Use Google, GitHub, or an email link
              </Link>
            </p>
          </section>

          <section
            aria-labelledby="oauth-create-title"
            className="order-first flex flex-col bg-[var(--rm-navy)] p-6 text-[var(--rm-on-navy)] sm:p-8 md:order-none"
          >
            <h2 id="oauth-create-title" className="rm-h2 !text-[var(--rm-on-navy)]">
              Create an account
            </h2>
            <p className="mt-2 text-sm">New to RiskModels? Start here.</p>
            <ul className="mt-5 list-disc space-y-2 pl-5 text-sm">
              <li>{`$${STARTER_CREDIT_USD} of credit, no card needed`}</li>
              <li>Use Google, GitHub, or an email link</li>
              <li>You return here to approve the connection</li>
            </ul>
            <div className="mt-6 md:mt-auto md:pt-6">
              <Link
                href={accountHref}
                data-testid="oauth-create-account"
                className="flex min-h-[2.75rem] w-full items-center justify-center rounded-sm bg-[var(--rm-on-navy)] px-5 text-[0.9375rem] font-medium text-[var(--rm-navy)] !no-underline hover:opacity-90"
              >
                Create an account
              </Link>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
