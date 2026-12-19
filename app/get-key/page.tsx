'use client';

import { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import type { User } from '@supabase/supabase-js';
import { Copy, Check, Trash2, Mail, LogOut, CreditCard, AlertCircle, Plus, Pencil, Bot } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/copy-to-clipboard';
import { LANDING_PATH_PARAM, captureFirstTouch, captureUTMFromURL, clearUTMData, getFirstTouch, getUTMData } from '@/lib/utm';
import { captureGclid, getStoredGclid, reportSignupConversion } from '@/lib/google-ads-conversion';
import { gtmAnalytics } from '@/lib/posthog-client';
import { WORKFLOWS, AGENT_CLIENTS, WORKFLOW_LABELS, parseWorkflow, parseAgentClient, type SetupWorkflow, type AgentClient } from '@/emails/engagement-content';
import { FIRST_LIVE_PROMPT_MCP } from '@/lib/mcp/activation';
import { isAuthorizeReturn } from '@/lib/oauth/authorize-return';
import { sanitizeRedirectPath } from '@/lib/auth/safe-redirect';
import { captchaEnabled, captchaOption } from '@/lib/auth/captcha';
import { SIGNUP_SITE } from '@/lib/auth/signup-site';
import { TurnstileWidget, type TurnstileHandle } from '@/components/TurnstileWidget';
import { OrgKeyPanel } from './OrgKeyPanel';

const MCP_CONNECTOR_URL = 'https://riskmodels.app/api/mcp/sse';
const MCP_INSTALL_CMD = 'npx -y riskmodels@latest install';

/** Same first call the setup email uses (emails/engagement-content.ts): a real endpoint, Bearer auth. */
const firstCallCurl = (plainKey: string) =>
  `curl --fail-with-body "https://riskmodels.app/api/metrics/NVDA" \\\n  -H "Authorization: Bearer ${plainKey}"`;

/** Why the last sign-in attempt did not complete (set by /auth/callback and middleware). */
type AuthFailure = 'expired' | 'other_device' | 'failed';
const AUTH_FAILURE_COPY: Record<AuthFailure, string> = {
  other_device:
    'That sign-in link was opened in a different browser or device from the one that asked for it, so it could not sign you in. A link only works in the browser where you requested it. Request a new link below and open it in this same browser, or use Google or GitHub.',
  expired:
    'That sign-in link has expired or was already used. Each link works once. Request a new one below.',
  failed:
    'Sign-in did not complete. Try again below. If you opened an email link in a different browser or device from the one that asked for it, request a new link here and open it in this same browser.',
};

interface ApiKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  status: 'active' | 'expired' | 'revoked';
}

interface AccountInfo {
  balance_usd: number;
  stripe_customer_id: string | null;
  stripe_payment_method_id: string | null;
  status: string;
}

/** One saved card from GET /api/stripe/payment-methods. */
interface SavedCard {
  id: string;
  brand: string;
  last4: string;
  exp_month: number | null;
  exp_year: number | null;
  is_default: boolean;
}

/** Google “G” mark — same paths as Risk_Models `riskmodels_net` auth modal for visual parity. */
function GoogleIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <path
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
        fill="#4285F4"
      />
      <path
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
        fill="#34A853"
      />
      <path
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
        fill="#EA4335"
      />
    </svg>
  );
}

function CopyButton({ text, onCopied }: { text: string; onCopied?: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void copyTextToClipboard(text).then((ok) => {
      if (ok) {
        setCopied(true);
        onCopied?.();
        setTimeout(() => setCopied(false), 2000);
      }
    });
  };
  return (
    <button onClick={copy} className="p-1.5 rounded hover:bg-zinc-700 text-zinc-400 hover:text-zinc-100 transition-colors" title="Copy">
      {copied ? <Check size={14} className="text-green-400" /> : <Copy size={14} />}
    </button>
  );
}

/** sessionStorage key — chosen over localStorage so a closed tab doesn't keep the code around forever. */
const REFERRAL_STORAGE_KEY = 'rm_referral_code';

/** Read once from URL or sessionStorage. URL wins if both are present (latest click). */
function readPersistedReferralCode(searchParams: URLSearchParams | null): string | null {
  if (typeof window === 'undefined') return null;
  const urlRef = searchParams?.get('ref') ?? null;
  if (urlRef) {
    try {
      window.sessionStorage.setItem(REFERRAL_STORAGE_KEY, urlRef);
    } catch {
      /* private browsing — fall through */
    }
    return urlRef;
  }
  try {
    return window.sessionStorage.getItem(REFERRAL_STORAGE_KEY);
  } catch {
    return null;
  }
}

function clearPersistedReferralCode() {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(REFERRAL_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function GetKeyPage() {
  const supabase = createClient();
  const searchParams = useSearchParams();
  const router = useRouter();

  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  // Auth form
  const [email, setEmail] = useState('');
  const [emailSent, setEmailSent] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authFailure, setAuthFailure] = useState<AuthFailure | null>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  // Supabase Auth captcha. Stays null (and unused) unless NEXT_PUBLIC_TURNSTILE_SITE_KEY is set.
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const turnstileRef = useRef<TurnstileHandle>(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [password, setPassword] = useState('');
  const [usePassword, setUsePassword] = useState(false);

  // Account + keys
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [dataLoading, setDataLoading] = useState(false);

  // Key generation
  const [newKeyName, setNewKeyName] = useState('');
  const [setupWorkflow, setSetupWorkflow] = useState<SetupWorkflow>('exploring');
  const [setupClient, setSetupClient] = useState<AgentClient>('other');
  const [generating, setGenerating] = useState(false);
  const [revealedKey, setRevealedKey] = useState<{ plainKey: string; name: string; auto?: boolean } | null>(null);
  /** User id the one-per-load bootstrap call has been made for. */
  const bootstrappedFor = useRef<string | null>(null);
  const revealedKeyRef = useRef<HTMLDivElement>(null);
  const [genError, setGenError] = useState('');
  const [setupSaved, setSetupSaved] = useState(false);
  const [hasSetup, setHasSetup] = useState(false);

  // Inline rename state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteTyped, setDeleteTyped] = useState('');
  const [deleteState, setDeleteState] = useState<'idle' | 'sending' | 'done' | 'error'>('idle');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);

  // Stripe flow — matches redirect query params from /api/stripe/setup-success
  const [stripeLoading, setStripeLoading] = useState(false);
  const [stripeSetupError, setStripeSetupError] = useState('');
  // Payment-methods management: list from Stripe, per-card remove, Add card.
  const [cards, setCards] = useState<SavedCard[]>([]);
  const [cardsLoading, setCardsLoading] = useState(false);
  const [removingCardId, setRemovingCardId] = useState<string | null>(null);
  const [cardsError, setCardsError] = useState('');
  // Prepay selection on the activation CTA. 0 = free start ($0 charged, $20 free).
  // Allowed amounts mirror ALLOWED_PREPAY_USD in /api/stripe/setup-session.
  const [prepayUsd, setPrepayUsd] = useState(0);
  // Top-up selection for already-activated users (dashboard "Add credits" card).
  const [topUpUsd, setTopUpUsd] = useState(25);
  const [stripeStatus, setStripeStatus] = useState<
    | 'success'
    | 'cancelled'
    | 'error'
    | 'incomplete'
    | 'account_error'
    | 'key_error'
    | 'processing'
    | null
  >(null);
  // Whether the just-completed checkout included the once-per-account $20 free
  // credit (from setup-success's `free` param) — drives the success-banner copy.
  const [freeCreditIncluded, setFreeCreditIncluded] = useState(false);

  // Handle code exchange and stripe query params on mount
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
      // Google Ads "Sign-up" conversion — fires once for newly-created accounts only.
      reportSignupConversion(session?.user ?? null);
    });

    /** Capture ?ref=CODE before any router.replace clears it. Persisted to sessionStorage so it
     *  survives the OAuth / magic-link round-trip even if `next=` doesn't preserve it. */
    readPersistedReferralCode(searchParams);

    /** First landing path + external referrer, once per browser (or the `lp` carried through sign-in). */
    captureFirstTouch(window.location.search);

    /** Persist the Google click id (gclid/wbraid/gbraid) for phase-2 offline activation import. */
    captureGclid(window.location.search);

    /** Persist UTM (utm_source/medium/campaign + referrer) so social/content signups
     *  are attributable. getUTMData() reads this back at signup; the capture call was
     *  previously missing, so utm-tagged inbound links recorded nothing. */
    captureUTMFromURL(window.location.search);

    const code = searchParams.get('code');
    const stripe = searchParams.get('stripe');

    // A failed sign-in lands here as ?error=auth&reason=…. Show why, keep any
    // `next` so a retry continues the same flow, and drop the error from the
    // URL so a reload does not show it again.
    if (searchParams.get('error') === 'auth') {
      const reason = searchParams.get('reason');
      setAuthFailure(reason === 'expired' || reason === 'other_device' ? reason : 'failed');
      const keepNext = sanitizeRedirectPath(searchParams.get('next'));
      router.replace(keepNext ? `/get-key?next=${encodeURIComponent(keepNext)}` : '/get-key');
    }

    if (stripe) {
      setFreeCreditIncluded(searchParams.get('free') === '1');
      const allowed = new Set([
        'success',
        'cancelled',
        'error',
        'incomplete',
        'account_error',
        'key_error',
        'processing',
      ]);
      setStripeStatus(allowed.has(stripe) ? (stripe as typeof stripeStatus) : 'error');
      router.replace('/get-key');
    }

    if (code) {
      supabase.auth.exchangeCodeForSession(code).then(({ data, error }) => {
        router.replace('/get-key');
        if (error) {
          // No PKCE verifier in this browser (link opened elsewhere) or a spent code.
          setAuthFailure('failed');
          supabase.auth.getUser().then(({ data: { user } }) => {
            setUser(user);
            setLoading(false);
          });
        } else {
          setUser(data.session?.user ?? null);
          // Fire the sign-up conversion on the OAuth / magic-link return (new accounts only).
          reportSignupConversion(data.session?.user ?? null);
          setLoading(false);
        }
      });
      return () => subscription.unsubscribe();
    }

    supabase.auth.getUser().then(({ data: { user } }) => {
      setUser(user);
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fetchAccountData = useCallback(async () => {
    setDataLoading(true);
    setCardsLoading(true);
    const [acctRes, keysRes, cardsRes] = await Promise.all([
      fetch('/api/account'),
      fetch('/api/agent-keys'),
      fetch('/api/stripe/payment-methods'),
    ]);
    if (acctRes.ok) setAccount(await acctRes.json());
    if (keysRes.ok) {
      const data = await keysRes.json();
      setKeys(data.keys ?? []);
      setHasSetup(!!data.setup);
      setSetupWorkflow(parseWorkflow(data.setup?.workflow) ?? 'exploring');
      setSetupClient(parseAgentClient(data.setup?.agent_client) ?? 'other');
    }
    if (cardsRes.ok) {
      const data = await cardsRes.json();
      setCards(data.cards ?? []);
    }
    setCardsLoading(false);
    setDataLoading(false);
  }, []);

  /**
   * First signed-in load: ONE server call creates the account with the starter
   * credit, writes first-touch attribution, and issues the first API key if the
   * user has never had one. The server makes it idempotent (a reload or a
   * second tab gets `key: null`); the ref only avoids a pointless repeat when
   * the auth listener re-emits the same user. Account data is read after it
   * returns, so nothing races it.
   */
  useEffect(() => {
    if (!user) {
      bootstrappedFor.current = null;
      return;
    }
    if (bootstrappedFor.current === user.id) {
      void fetchAccountData();
      return;
    }
    bootstrappedFor.current = user.id;
    void (async () => {
      setDataLoading(true);
      try {
        const utm = getUTMData();
        const firstTouch = getFirstTouch();
        const res = await fetch('/api/get-key/bootstrap', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            gclid: getStoredGclid(),
            utm,
            landing_path: firstTouch?.landing_path ?? utm?.landing_path ?? null,
            referrer: firstTouch?.referrer ?? null,
            referral_code: readPersistedReferralCode(searchParams),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { key?: { plainKey?: string; name?: string } | null };
          if (data.key?.plainKey) {
            setRevealedKey({ plainKey: data.key.plainKey, name: data.key.name ?? 'API Key 1', auto: true });
            gtmAnalytics.apiKeyCreated();
            reportSignupConversion(user);
            clearPersistedReferralCode();
            clearUTMData();
          }
        }
      } catch {
        /* offline / blocked: the Generate button below still works */
      }
      await fetchAccountData();
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, fetchAccountData]);

  useEffect(() => {
    if (revealedKey) {
      revealedKeyRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [revealedKey]);

  useEffect(() => {
    if (!loading && !user) {
      gtmAnalytics.signupFormViewed('get_key_page');
    }
  }, [loading, user]);

  useEffect(() => {
    if (user && stripeStatus === 'success') {
      void fetchAccountData();
    }
  }, [user, stripeStatus, fetchAccountData]);

  /** Click id, UTM and first landing path, as query params for the sign-in round trip:
   *  a magic link opened from a mail app lands in a browser context with empty
   *  localStorage, and the return re-captures them from the URL (2026-09-29 test
   *  signup lost its gclid this way). `lp` keeps the real landing path, which is
   *  otherwise recorded as /get-key. */
  const attributionParams = (withRef: boolean) => {
    const params = new URLSearchParams();
    const ref = withRef ? readPersistedReferralCode(searchParams) : null;
    if (ref) params.set('ref', ref);
    const gclid = getStoredGclid();
    if (gclid) params.set('gclid', gclid);
    const utm = getUTMData();
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'] as const) {
      const v = utm?.[k];
      if (typeof v === 'string' && v) params.set(k, v);
    }
    const landing = getFirstTouch()?.landing_path ?? utm?.landing_path;
    if (landing) params.set(LANDING_PATH_PARAM, landing);
    return params;
  };

  /** OAuth / connector flow: an upstream page (e.g. /oauth/authorize) sends the
   *  user here with ?next=<internal path>. One shared sanitizer decides what is
   *  an internal path (lib/auth/safe-redirect.ts); anything else is ignored. */
  const explicitNext = () => sanitizeRedirectPath(searchParams.get('next'));

  const buildNextPath = () => {
    const nextParam = explicitNext();
    if (nextParam) return nextParam;
    const qs = attributionParams(true).toString();
    return qs ? `/get-key?${qs}` : '/get-key';
  };

  /** Build at click time only — `window` is undefined during SSR. With an explicit
   *  `next` the attribution cannot ride inside it, so it goes on the callback URL
   *  and /auth/callback records it server-side. */
  const authCallbackUrl = () => {
    const url = new URL('/auth/callback', window.location.origin);
    url.searchParams.set('next', buildNextPath());
    if (explicitNext()) {
      attributionParams(false).forEach((v, k) => url.searchParams.set(k, v));
    }
    return url.toString();
  };

  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthLoading(true);
    setAuthError('');
    setAuthFailure(null);
    if (captchaEnabled() && !captchaToken) {
      setAuthError('Wait for the verification check above the button to finish, then try again.');
      setAuthLoading(false);
      return;
    }
    gtmAnalytics.signupFormSubmitted(email);
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: authCallbackUrl(),
        // Lands in user_metadata when this call creates the user.
        data: { signup_site: SIGNUP_SITE },
        ...captchaOption(captchaToken),
      },
    });
    // A captcha token is single-use, whatever the outcome.
    turnstileRef.current?.reset();
    if (error) {
      setAuthError(error.message);
      gtmAnalytics.signupError(error.message);
    } else {
      setEmailSent(true);
      gtmAnalytics.signupSuccess('magic_link');
    }
    setAuthLoading(false);
  };

  /**
   * Email + password, for accounts that were issued a password (e.g. MCP
   * directory reviewers, who cannot receive a magic link). Supabase sets the
   * session cookie client-side; an internal `next` (the OAuth authorize page)
   * is then loaded so the connector flow continues. Never creates accounts.
   */
  const signInWithPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthLoading(true);
    setAuthError('');
    setAuthFailure(null);
    if (captchaEnabled() && !captchaToken) {
      setAuthError('Wait for the verification check above the button to finish, then try again.');
      setAuthLoading(false);
      return;
    }
    const captcha = captchaOption(captchaToken);
    const { error } = await supabase.auth.signInWithPassword(
      captcha.captchaToken ? { email, password, options: captcha } : { email, password },
    );
    turnstileRef.current?.reset();
    setAuthLoading(false);
    if (error) {
      setAuthError(error.message);
      return;
    }
    setPassword('');
    const nextParam = explicitNext();
    if (nextParam) {
      window.location.href = nextParam;
    }
  };

  const oauthRedirectTo = () => authCallbackUrl();

  const signInWithGitHub = async () => {
    setAuthError('');
    setAuthFailure(null);
    await supabase.auth.signInWithOAuth({
      provider: 'github',
      options: { redirectTo: oauthRedirectTo() },
    });
  };

  /** Google — same Supabase provider as Risk_Models (`riskmodels_net` auth-context). Enable in Supabase → Authentication → Providers. */
  const signInWithGoogle = async () => {
    setAuthError('');
    setAuthFailure(null);
    // In the OAuth connector flow, always show Google's account chooser so a
    // user switching accounts is not signed straight back into the last one.
    const chooseAccount = isAuthorizeReturn(searchParams.get('next'));
    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: oauthRedirectTo(),
        ...(chooseAccount ? { queryParams: { prompt: 'select_account' } } : {}),
      },
    });
  };

  const requestAccountDeletion = async () => {
    setDeleteState('sending');
    setDeleteError(null);
    try {
      const res = await fetch('/api/account/delete-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) throw new Error(body.error || 'The request failed. Email service@riskmodels.app to finish it.');
      setDeleteState('done');
      await supabase.auth.signOut();
    } catch (e) {
      setDeleteState('error');
      setDeleteError(e instanceof Error ? e.message : 'The request failed. Email service@riskmodels.app to finish it.');
    }
  };

  const signOut = async () => {
    await supabase.auth.signOut();
    setAccount(null);
    setKeys([]);
    setStripeStatus(null);
  };

  /** Start a Stripe Checkout. `amount` 0 → setup mode (free $20); >0 → payment mode
   *  (charge + save card). Used by both the activation CTA and the dashboard top-up. */
  const startStripeSetup = async (amount: number) => {
    setStripeLoading(true);
    setStripeSetupError('');
    const res = await fetch('/api/stripe/setup-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prepayUsd: amount }),
    });
    if (res.ok) {
      const { url } = await res.json();
      window.location.href = url;
    } else {
      let msg = 'Could not start Stripe checkout. Try again or sign out and back in.';
      try {
        const j = (await res.json()) as { error?: string };
        if (j.error) msg = j.error;
      } catch {
        /* ignore */
      }
      setStripeSetupError(msg);
      setStripeLoading(false);
    }
  };

  const generateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setGenerating(true);
    setGenError('');
    setRevealedKey(null);
    // Pass the user's name if they typed one; otherwise omit so the server
    // auto-numbers ("API Key 1", "API Key 2", …). Sending a literal fallback
    // like "API Key" would override the server's numbering logic.
    const trimmed = newKeyName.trim();
    const referralCode = readPersistedReferralCode(searchParams);
    const payload: Record<string, unknown> = {};
    payload.workflow = setupWorkflow;
    payload.agent_client = setupWorkflow === 'agent' ? setupClient : null;
    if (trimmed) payload.name = trimmed;
    if (referralCode) payload.referral_code = referralCode;
    const signupUtm = getUTMData();
    if (signupUtm) payload.utm = signupUtm;
    const gclid = getStoredGclid();
    if (gclid) payload.gclid = gclid;
    const res = await fetch('/api/agent-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      setGenError(data.error ?? 'Failed to generate key');
      gtmAnalytics.signupError(data.error ?? 'Failed to generate key');
    } else {
      gtmAnalytics.apiKeyCreated();
      setRevealedKey({ plainKey: data.key.plainKey, name: data.key.name });
      void copyTextToClipboard(data.key.plainKey).then((copied) => {
        if (copied) gtmAnalytics.apiKeyCopied(data.key.plainKey);
      });
      setNewKeyName('');
      /** Backstop the Sign-up conversion: if the auth-state / code-exchange fire was
       *  missed (e.g. gtag not ready on the redirect return), creating the first key
       *  for a freshly-created account is a reliable second chance. reportSignupConversion
       *  dedupes per account and only fires within the new-account window, so this is a
       *  no-op for returning users and never double-counts. */
      reportSignupConversion(user);
      /** Clear the stored ref so a second key issued in the same session isn't double-attributed. */
      clearPersistedReferralCode();
      clearUTMData();
      await fetchAccountData();
    }
    setGenerating(false);
  };

  const saveSetupChoice = async () => {
    setSetupSaved(false);
    try {
      const res = await fetch('/api/agent-keys', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'setup', workflow: setupWorkflow, agent_client: setupClient }) });
      if (!res.ok) throw new Error('Could not save setup choice.');
      setSetupSaved(true);
    } catch { setGenError('Could not save setup choice. Please try again.'); }
  };

  const revokeKey = async (id: string) => {
    if (!confirm('Revoke this key? Any apps using it will stop working immediately.')) return;
    gtmAnalytics.apiKeyRevoked();
    await fetch('/api/agent-keys', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    await fetchAccountData();
  };

  const removeCard = async (id: string, label: string) => {
    if (!confirm(`Remove ${label}? If it was the default, auto-refill moves to another card on file — or turns off when none remain.`)) return;
    setRemovingCardId(id);
    setCardsError('');
    try {
      const res = await fetch('/api/stripe/payment-method', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentMethodId: id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setCardsError(data?.error ?? 'Failed to remove card. Please try again.');
        return;
      }
      await fetchAccountData();
    } finally {
      setRemovingCardId(null);
    }
  };

  const startRename = (k: ApiKey) => {
    setRenamingId(k.id);
    setRenameDraft(k.name);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameDraft('');
  };

  const saveRename = async (id: string) => {
    const name = renameDraft.trim();
    if (!name) {
      cancelRename();
      return;
    }
    // No-op if unchanged
    const current = keys.find((k) => k.id === id);
    if (current && current.name === name) {
      cancelRename();
      return;
    }
    setRenameSaving(true);
    try {
      const res = await fetch('/api/agent-keys', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, name }),
      });
      if (res.ok) {
        await fetchAccountData();
        cancelRename();
      }
    } finally {
      setRenameSaving(false);
    }
  };

  const formatDate = (iso: string) =>
    new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

  const formatBalance = (usd: number) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(usd);

  const hasBalance = (account?.balance_usd ?? 0) > 0;
  const hasStripeCustomer = Boolean(account?.stripe_customer_id);
  const hasPaymentMethod = Boolean(account?.stripe_payment_method_id);

  if (loading) {
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center">
        <div className="w-5 h-5 border-2 border-zinc-600 border-t-zinc-300 rounded-full animate-spin" />
      </div>
    );
  }

  // ── Signed-out ───────────────────────────────────────────────────────────────
  if (!user) {
    // Sent here by a connector (Claude, ChatGPT): the goal is an account, not a key.
    const connecting = isAuthorizeReturn(explicitNext());
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center px-4">
        <div className="w-full max-w-md">
          {/* Once the link is sent, the sign-in choices no longer apply. */}
          {!emailSent && <div className="mb-8 text-center">
            <p className="rm-label">{connecting ? 'Connector' : 'API key'}</p>
            <h1 className="rm-h1 mt-3 !text-[2.25rem]">
              {connecting ? 'Create an account or sign in' : 'Get an API key'}
            </h1>
            <p className="text-zinc-400 mt-2 text-sm">
              Sign in with Google, GitHub or an email link.
            </p>
            <p className="mt-2 text-xs leading-relaxed text-zinc-500" data-testid="key-holder-signin-hint">
              Already hold a key we emailed you? Use the email link with that same address so you land on the
              account that holds your key and credits. A different Google or GitHub address opens a separate,
              empty account.
            </p>
            {connecting ? (
              <p className="mt-3 text-sm leading-relaxed text-zinc-400" data-testid="connector-signup-hint">
                A new account receives $20 of credit at sign-in. No card or API key is needed. You then return to
                approve the connection.
              </p>
            ) : (
              <p className="mt-3 text-sm leading-relaxed text-zinc-400">
                A new account receives $20 of credit at sign-in, and the key is shown with a request you can
                paste into a terminal. No card is needed. An AI assistant can connect without a key:{' '}
                <Link href="/docs/agent-integration" className="rm-link">connector setup</Link>.
              </p>
            )}
          </div>}

          {emailSent ? (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-8 text-center">
              <Mail size={32} className="mx-auto text-blue-400 mb-3" />
              <h1 className="text-zinc-100 font-semibold text-lg mb-2">Check your inbox</h1>
              <p className="text-zinc-400 text-sm">
                We sent a sign-in link to <span className="text-zinc-200 font-medium">{email}</span>. The subject is
                &ldquo;Your secure login for RiskModels&rdquo;.
              </p>
              <p className="text-zinc-400 text-sm mt-3" data-testid="email-link-rules">
                Open it in this browser within 10 minutes. The link works once. If it is not in your inbox, check your
                other folders and spam.
              </p>
              <button onClick={() => { setEmailSent(false); setEmail(''); }} className="mt-6 text-xs text-zinc-500 hover:text-zinc-300 transition-colors">
                Use a different email
              </button>
            </div>
          ) : (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-8 space-y-5">
              {authFailure && (
                <div
                  role="alert"
                  data-testid="auth-failure"
                  className="text-amber-100 text-sm bg-amber-950/30 border border-amber-700/40 rounded-lg px-4 py-3"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle size={15} className="flex-shrink-0 mt-0.5 text-amber-400" />
                    <div>
                      <p className="font-semibold text-amber-200">You are not signed in</p>
                      <p className="mt-1 text-amber-100/90 leading-relaxed">{AUTH_FAILURE_COPY[authFailure]}</p>
                      <button
                        type="button"
                        data-testid="auth-failure-retry"
                        onClick={() => {
                          setAuthFailure(null);
                          setAuthError('');
                          emailInputRef.current?.focus();
                        }}
                        className="mt-2 text-xs font-semibold text-amber-200 underline hover:text-white"
                      >
                        Try again
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {authError && (
                <div className="flex items-start gap-2 text-red-400 text-xs bg-red-950/30 border border-red-800/40 rounded-lg px-3 py-2">
                  <AlertCircle size={13} className="flex-shrink-0 mt-0.5" />
                  {authError}
                </div>
              )}

              {/* OAuth — Google + GitHub (provider config shared concept with Risk_Models riskmodels_net) */}
              <button
                type="button"
                onClick={signInWithGoogle}
                className="w-full flex items-center justify-center gap-3 py-2.5 rounded-lg bg-white hover:bg-zinc-100 text-zinc-900 font-semibold text-sm transition-colors border border-zinc-200"
              >
                <GoogleIcon className="w-5 h-5 flex-shrink-0" />
                Continue with Google
              </button>

              <button
                type="button"
                onClick={signInWithGitHub}
                className="w-full flex items-center justify-center gap-3 py-2.5 rounded-lg bg-zinc-100 hover:bg-white text-zinc-900 font-semibold text-sm transition-colors"
              >
                <svg viewBox="0 0 24 24" className="w-5 h-5 flex-shrink-0" fill="currentColor">
                  <path d="M12 0C5.37 0 0 5.373 0 12c0 5.303 3.438 9.8 8.205 11.387.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.385-1.335-1.755-1.335-1.755-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.605-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 21.795 24 17.298 24 12c0-6.627-5.373-12-12-12z" />
                </svg>
                Continue with GitHub
              </button>

              {/* Divider */}
              <div className="flex items-center gap-3">
                <div className="flex-1 border-t border-zinc-700" />
                <span className="text-xs text-zinc-500">or</span>
                <div className="flex-1 border-t border-zinc-700" />
              </div>

              {/* Email magic link — fallback; or email + password for issued accounts */}
              <form onSubmit={usePassword ? signInWithPassword : signIn} className="space-y-3">
                <div>
                  <label className="block text-sm font-medium text-zinc-300 mb-1.5">Email address</label>
                  <input
                    ref={emailInputRef}
                    type="email" required value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="w-full px-3 py-2.5 rounded-lg bg-zinc-800 border border-zinc-700 text-zinc-100 placeholder-zinc-500 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500/50"
                  />
                </div>
                {usePassword && (
                  <div>
                    <label className="block text-sm font-medium text-zinc-300 mb-1.5">Password</label>
                    <input
                      type="password" required value={password} autoComplete="current-password"
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full px-3 py-2.5 rounded-lg bg-zinc-800 border border-zinc-700 text-zinc-100 placeholder-zinc-500 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500/50"
                    />
                  </div>
                )}
                {/* Renders nothing unless NEXT_PUBLIC_TURNSTILE_SITE_KEY is set. */}
                <TurnstileWidget ref={turnstileRef} onToken={setCaptchaToken} />
                <button type="submit" disabled={authLoading}
                  className="w-full py-2.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 disabled:opacity-50 text-zinc-100 font-semibold text-sm transition-colors">
                  {usePassword
                    ? authLoading ? 'Signing in…' : 'Sign in'
                    : authLoading ? 'Sending…' : 'Send magic link'}
                </button>
                <button
                  type="button"
                  onClick={() => { setUsePassword((v) => !v); setAuthError(''); setPassword(''); }}
                  className="w-full text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
                  data-testid="toggle-password-sign-in"
                >
                  {usePassword ? 'Email me a magic link instead' : 'Sign in with a password instead'}
                </button>
              </form>

              <p className="text-center text-xs text-zinc-500">New accounts are created automatically.</p>
            </div>
          )}
          {!connecting && !emailSent && <p className="text-xs text-zinc-500 mt-3">
            After sign-in your first API key is created and shown once on this page; usage is under{' '}
            <Link href="/account/usage" className="text-primary hover:underline">
              Account → Usage
            </Link>
            . See{' '}
            <Link href="/docs/authentication" className="text-primary hover:underline">
              Authentication
            </Link>{' '}
            for scopes and billing details.
          </p>}
        </div>
      </div>
    );
  }

  // ── Signed-in dashboard ──────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-zinc-950 py-16 px-4">
      <div className="max-w-2xl mx-auto">

        {/* Header */}
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1 className="rm-h1 !text-[2.25rem]">API keys</h1>
            <p className="text-zinc-400 text-sm mt-1">{user.email}</p>
          </div>
          <div className="flex items-center gap-4">
            <Link
              href="/account/usage"
              className="text-xs font-semibold text-zinc-400 hover:text-zinc-200 transition-colors"
            >
              Usage
            </Link>
            {account && (
              <span className="text-sm text-zinc-300 font-medium">
                Balance: <span className={account.balance_usd > 0 ? 'text-green-400' : 'text-red-400'}>
                  {formatBalance(account.balance_usd)}
                </span>
              </span>
            )}
            <button onClick={signOut} className="flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300 transition-colors">
              <LogOut size={13} /> Sign out
            </button>
          </div>
        </div>

        {/* The full key: issued on first load, or by Generate below. Shown once. */}
        {revealedKey && (
          <div
            ref={revealedKeyRef}
            data-testid="revealed-key"
            className="mb-6 rounded-xl border border-green-700/40 bg-green-950/20 p-5"
          >
            <div className="flex items-center gap-2 mb-1">
              <Check size={15} className="text-green-400 flex-shrink-0" />
              <span className="text-green-300 font-semibold text-sm">
                {revealedKey.auto
                  ? 'Your API key is ready — copy it now'
                  : `${revealedKey.name} — copy this full key now`}
              </span>
            </div>
            <p className="text-zinc-400 text-xs mb-3">
              {revealedKey.auto
                ? 'We created your first key for you. This is the only time the full key is shown; the list below stores a prefix and cannot recover it. If you lose it, generate another below.'
                : 'This is the only time the full key is shown. The list below stores a prefix and cannot recover it.'}
            </p>
            <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2.5">
              <code className="flex-1 text-sm font-mono text-zinc-100 break-all select-all" data-testid="revealed-key-value">
                {revealedKey.plainKey}
              </code>
              <CopyButton
                text={revealedKey.plainKey}
                onCopied={() => gtmAnalytics.apiKeyCopied(revealedKey.plainKey)}
              />
            </div>
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-zinc-500 mt-4 mb-1.5">
              First request — paste into a terminal
            </p>
            <div className="flex items-start gap-2 bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2.5">
              <pre className="flex-1 text-xs font-mono text-zinc-200 whitespace-pre-wrap break-all" data-testid="revealed-key-curl">
                {firstCallCurl(revealedKey.plainKey)}
              </pre>
              <CopyButton text={firstCallCurl(revealedKey.plainKey)} />
            </div>
            <p className="text-zinc-500 text-xs mt-2">
              Returns JSON with NVDA risk metrics. Replace NVDA with a ticker you follow. Costs a fraction of a cent from your $20 credit.
            </p>
          </div>
        )}

        {/* MCP first — OAuth connector, no card. Matches how most external accounts already arrive. */}
        <div className="mb-6 rounded-xl border border-zinc-800 bg-zinc-900 p-5">
          <h2 className="text-sm font-semibold text-zinc-200 mb-1 flex items-center gap-2">
            <Bot size={14} /> Connect Claude, Cursor, or another MCP client
          </h2>
          <p className="text-xs text-zinc-500 mb-3 leading-relaxed">
            Add a custom connector, sign in once, done. No API key and no card.
            After Connect, paste the first prompt so the first call from the model reads live data.
          </p>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-zinc-500 mb-1.5">
            MCP connector URL
          </p>
          <div className="flex items-center gap-2 bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 mb-3">
            <code className="flex-1 text-sm font-mono text-zinc-100 break-all">{MCP_CONNECTOR_URL}</code>
            <CopyButton text={MCP_CONNECTOR_URL} />
          </div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-zinc-500 mb-1.5">
            First prompt after Connect
          </p>
          <div className="bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 mb-3">
            <p className="text-xs font-mono text-zinc-300 leading-snug">{FIRST_LIVE_PROMPT_MCP}</p>
            <div className="mt-1 flex justify-end">
              <CopyButton text={FIRST_LIVE_PROMPT_MCP} />
            </div>
          </div>
          <p className="text-xs text-zinc-500 leading-relaxed">
            CLI (needs a key from Generate below):{' '}
            <code className="font-mono text-zinc-400">RISKMODELS_API_KEY=… {MCP_INSTALL_CMD}</code>
            . That registers the MCP server and installs the five playbook skills.{' '}
            <code className="font-mono text-zinc-400">--no-skills</code> registers the server only.
            Skills alone:{' '}
            <code className="font-mono text-zinc-400">npx skills add BlueWaterCorp/riskmodels-plugin</code>
            . OpenBB Workspace uses the same generated key as{' '}
            <code className="font-mono text-zinc-400">X-API-KEY</code> at{' '}
            <code className="font-mono text-zinc-400">https://riskmodels.app/openbb</code>.
          </p>
        </div>

        {/* Stripe success banner */}
        {stripeStatus === 'success' && (
          <div className="mb-6 rounded-xl border border-green-700/40 bg-green-950/20 p-4 flex items-start gap-3">
            <Check size={16} className="text-green-400 flex-shrink-0 mt-0.5" />
            <div>
              <p className="text-green-300 font-semibold text-sm">
                Card verified — credits added{account ? ` (balance ${formatBalance(account.balance_usd)})` : ''}
              </p>
              <p className="text-zinc-400 text-xs mt-0.5">
                {revealedKey
                  ? 'Your API key is shown above; copy it now. '
                  : keys.some((k) => k.status === 'active')
                  ? 'Your API keys are listed below. '
                  : 'Generate an API key below to start. '}
                {freeCreditIncluded
                  ? 'Includes your $20 free credit; auto-refill stays off until you enable it.'
                  : 'Auto-refill stays off until you enable it.'}
              </p>
            </div>
          </div>
        )}

        {stripeStatus === 'cancelled' && (
          <div className="mb-6 rounded-xl border border-zinc-700 bg-zinc-900 p-4 flex items-start gap-3">
            <AlertCircle size={16} className="text-zinc-400 flex-shrink-0 mt-0.5" />
            <p className="text-zinc-400 text-sm">Card setup was canceled. You can still generate a key; add a card later for auto-refill.</p>
          </div>
        )}

        {stripeStatus === 'error' && (
          <div className="mb-6 rounded-xl border border-red-800/40 bg-red-950/20 p-4 flex items-start gap-3">
            <AlertCircle size={16} className="text-red-400 flex-shrink-0 mt-0.5" />
            <p className="text-red-400 text-sm">
              Something went wrong finishing card setup. Try &quot;Add card&quot; again. If it keeps failing, contact support with your sign-in email.
            </p>
          </div>
        )}

        {stripeStatus === 'incomplete' && (
          <div className="mb-6 rounded-xl border border-amber-800/40 bg-amber-950/20 p-4 flex items-start gap-3">
            <AlertCircle size={16} className="text-amber-400 flex-shrink-0 mt-0.5" />
            <p className="text-amber-200/90 text-sm">
              Stripe checkout did not complete. Finish entering your card or try &quot;Add card&quot; again.
            </p>
          </div>
        )}

        {stripeStatus === 'processing' && (
          <div className="mb-6 rounded-xl border border-blue-800/40 bg-blue-950/20 p-4 flex items-start gap-3">
            <AlertCircle size={16} className="text-blue-400 flex-shrink-0 mt-0.5" />
            <p className="text-blue-200/90 text-sm">
              Verification is still finishing (common after Link / SMS). Wait a few seconds and refresh this page — your credits and key should appear once Stripe marks the session complete.
            </p>
          </div>
        )}

        {stripeStatus === 'account_error' && (
          <div className="mb-6 rounded-xl border border-red-800/40 bg-red-950/20 p-4 flex items-start gap-3">
            <AlertCircle size={16} className="text-red-400 flex-shrink-0 mt-0.5" />
            <p className="text-red-400 text-sm">
              Your card may be saved, but we could not update your billing account. Contact support with your sign-in email so we can link it manually.
            </p>
          </div>
        )}

        {stripeStatus === 'key_error' && (
          <div className="mb-6 rounded-xl border border-amber-800/40 bg-amber-950/20 p-4 flex items-start gap-3">
            <AlertCircle size={16} className="text-amber-400 flex-shrink-0 mt-0.5" />
            <p className="text-amber-200/90 text-sm">
Card verified and credits should be on your account. Use &quot;Generate&quot; below to create a key; if that fails, refresh the page or contact support.
            </p>
          </div>
        )}

        {/* Generate — signed-in; $20 starter is granted on account load, no card required. */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-5 mb-6">
            <h2 className="text-sm font-semibold text-zinc-200 mb-3 flex items-center gap-2">
              <Plus size={14} /> {keys.length > 0 || revealedKey ? 'Generate another key' : 'Generate new key'}
            </h2>
            <form onSubmit={generateKey} className="space-y-2">
              <label htmlFor="setup-workflow" className="block text-sm text-zinc-300">How will you use RiskModels? <span className="text-zinc-500">(optional)</span></label>
              <select id="setup-workflow" value={setupWorkflow} onChange={e=>{setSetupWorkflow(e.target.value as SetupWorkflow);setSetupSaved(false);}} className="w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-100">
                {WORKFLOWS.map(w=><option key={w} value={w}>{WORKFLOW_LABELS[w]}</option>)}
              </select>
              {setupWorkflow==='agent'&&<>
                <label htmlFor="setup-client" className="block text-sm text-zinc-300">Which assistant?</label>
                <select id="setup-client" value={setupClient} onChange={e=>{setSetupClient(e.target.value as AgentClient);setSetupSaved(false);}} className="w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-100">
                  {AGENT_CLIENTS.map(c=><option key={c} value={c}>{({claude:'Claude',chatgpt:'ChatGPT',codex:'Codex',cursor:'Cursor',other:'Other / not sure'})[c]}</option>)}
                </select>
              </>}
              <p className="text-xs text-zinc-500">We will tailor your setup email. You can use the same key across tools.</p>
              {(keys.length > 0 || hasSetup) && <div className="flex items-center gap-3"><button type="button" onClick={()=>void saveSetupChoice()} className="text-xs text-blue-300 underline">Save setup choice without creating a key</button>{setupSaved&&<span role="status" className="text-xs text-green-400">Saved</span>}</div>}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  maxLength={60}
                  placeholder="Name — e.g. Production, Colab, CI"
                  className="flex-1 px-3 py-2 rounded-lg bg-zinc-800 border border-zinc-700 text-zinc-100 placeholder-zinc-500 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500/50"
                />
                <button type="submit" disabled={generating}
                  className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-semibold text-sm transition-colors whitespace-nowrap">
                  {generating ? 'Generating…' : 'Generate'}
                </button>
              </div>
              <p className="text-xs text-zinc-500">Leave blank to auto-name (API Key 1, 2, …). The full key is shown once, in the green box at the top of this page — the list is a prefix only.</p>
            </form>
            {genError && (
              <p className="text-red-400 text-xs mt-2 bg-red-950/30 border border-red-800/40 rounded px-3 py-1.5">
                {genError}
              </p>
            )}
          </div>

        <OrgKeyPanel
          keyName={newKeyName}
          onKeyCreated={async (key) => {
            setRevealedKey(key);
            void copyTextToClipboard(key.plainKey);
            setNewKeyName('');
            await fetchAccountData();
          }}
        />

        {/* Optional card — refill only. Generate and MCP work without it. */}
        {!dataLoading && !hasPaymentMethod && !hasStripeCustomer && (
          <div className="mb-6 rounded-xl border border-zinc-800 bg-zinc-900 p-5">
            <div className="flex items-start gap-4">
              <div className="flex-shrink-0 w-10 h-10 rounded-full bg-zinc-800 border border-zinc-700 flex items-center justify-center">
                <CreditCard size={18} className="text-zinc-400" />
              </div>
              <div className="flex-1">
                <h2 className="text-zinc-100 font-semibold text-base mb-1">
                  Optional: add a card for auto-refill
                </h2>
                <p className="text-zinc-400 text-sm mb-4 leading-relaxed">
                  {hasBalance
                    ? 'Credits are already on this account. A card is only needed for auto-refill or to prepay more. Auto-refill stays off until you turn it on.'
                    : '$20 in free credits is granted on this page. A card is only needed for auto-refill or to prepay more.'}
                </p>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
                  {[0, 25, 50, 100].map((amount) => {
                    const selected = prepayUsd === amount;
                    return (
                      <button
                        key={amount}
                        type="button"
                        onClick={() => setPrepayUsd(amount)}
                        aria-pressed={selected}
                        className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                          selected
                            ? 'border-blue-500 bg-blue-950/40 ring-1 ring-blue-500/40'
                            : 'border-zinc-700 bg-zinc-900/60 hover:border-zinc-600'
                        }`}
                      >
                        <div className="text-sm font-semibold text-zinc-100">
                          {amount === 0 ? 'Card only' : `$${amount}`}
                        </div>
                        <div className="text-[11px] text-zinc-400 mt-0.5">
                          {amount === 0 ? 'no charge now' : `+$${amount} prepaid`}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {stripeSetupError && (
                  <p className="text-red-400 text-xs mb-3 bg-red-950/30 border border-red-800/40 rounded-lg px-3 py-2">
                    {stripeSetupError}
                  </p>
                )}
                <button onClick={() => startStripeSetup(prepayUsd)} disabled={stripeLoading}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 disabled:opacity-50 text-zinc-100 font-semibold text-sm transition-colors">
                  <CreditCard size={15} />
                  {stripeLoading
                    ? 'Redirecting to Stripe…'
                    : prepayUsd > 0
                    ? `Pay $${prepayUsd} and save card`
                    : 'Add card'}
                </button>
                <p className="text-xs text-zinc-500 mt-3">
                  {prepayUsd > 0
                    ? `You'll be charged $${prepayUsd} now. Secured by Stripe — we never store raw card details.`
                    : 'You won’t be charged now. Secured by Stripe — we never store raw card details.'}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Payment methods — list / add / remove saved cards */}
        {hasStripeCustomer && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-5 mb-6">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold text-zinc-200 flex items-center gap-2">
                <CreditCard size={14} /> Payment methods
              </h2>
              <button
                onClick={() => startStripeSetup(0)}
                disabled={stripeLoading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900/60 px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:border-zinc-500 hover:text-zinc-100 disabled:opacity-50 transition-colors"
              >
                <Plus size={12} /> Add card
              </button>
            </div>
            {cards.length > 0 ? (
              <ul className="divide-y divide-zinc-800/70">
                {cards.map((c) => {
                  const label = `${c.brand} •••• ${c.last4}`;
                  return (
                    <li key={c.id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                      <CreditCard size={16} className="text-zinc-500 flex-shrink-0" />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-zinc-200 capitalize">
                          {label}
                          {c.is_default && (
                            <span className="ml-2 rounded border border-blue-800/60 bg-blue-950/40 px-1.5 py-0.5 text-[10px] font-semibold text-blue-300 align-middle">
                              Default
                            </span>
                          )}
                        </p>
                        {c.exp_month != null && c.exp_year != null && (
                          <p className="text-xs text-zinc-500">
                            Expires {String(c.exp_month).padStart(2, '0')}/{String(c.exp_year).slice(-2)}
                          </p>
                        )}
                      </div>
                      <button
                        onClick={() => removeCard(c.id, label)}
                        disabled={removingCardId === c.id}
                        className="p-1.5 rounded hover:bg-red-900/30 text-zinc-600 hover:text-red-400 disabled:opacity-50 transition-colors"
                        title={removingCardId === c.id ? 'Removing…' : `Remove ${label}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-xs text-zinc-500">
                {cardsLoading ? 'Loading cards…' : 'No cards on file. Add one to enable top-ups and auto-refill.'}
              </p>
            )}
            {cards.length > 0 && (
              <p className="text-[11px] text-zinc-600 mt-3">
                Top-ups and auto-refill charge the default card. Adding a card makes it the default.
              </p>
            )}
            {cardsError && (
              <p className="text-red-400 text-xs mt-3 bg-red-950/30 border border-red-800/40 rounded-lg px-3 py-2">
                {cardsError}
              </p>
            )}
          </div>
        )}

        {/* Add credits — top up an already-activated account against the saved card */}
        {hasPaymentMethod && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-5 mb-6">
            <h2 className="text-sm font-semibold text-zinc-200 mb-1 flex items-center gap-2">
              <CreditCard size={14} /> Add credits
            </h2>
            <p className="text-xs text-zinc-500 mb-3">
              Prepay to top up your balance. Charged to your card on file via Stripe.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex gap-2">
                {[25, 50, 100].map((amount) => {
                  const selected = topUpUsd === amount;
                  return (
                    <button
                      key={amount}
                      type="button"
                      onClick={() => setTopUpUsd(amount)}
                      aria-pressed={selected}
                      className={`rounded-lg border px-4 py-2 text-sm font-semibold transition-colors ${
                        selected
                          ? 'border-blue-500 bg-blue-950/40 text-zinc-100 ring-1 ring-blue-500/40'
                          : 'border-zinc-700 bg-zinc-900/60 text-zinc-300 hover:border-zinc-600'
                      }`}
                    >
                      ${amount}
                    </button>
                  );
                })}
              </div>
              <button
                onClick={() => startStripeSetup(topUpUsd)}
                disabled={stripeLoading}
                className="ml-auto inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-semibold text-sm transition-colors whitespace-nowrap"
              >
                <CreditCard size={14} />
                {stripeLoading ? 'Redirecting…' : `Add $${topUpUsd} credits`}
              </button>
            </div>
            {stripeSetupError && (
              <p className="text-red-400 text-xs mt-3 bg-red-950/30 border border-red-800/40 rounded-lg px-3 py-2">
                {stripeSetupError}
              </p>
            )}
          </div>
        )}

        {/* API Keys list */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900 overflow-hidden">
          <div className="px-5 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-200">
              Your API keys
            </h2>
            <div className="flex items-center gap-3">
              {keys.length > 0 && (
                <span className="text-xs text-zinc-500">
                  {keys.filter(k => k.status === 'active').length} active
                  {keys.filter(k => k.status === 'revoked').length > 0 &&
                    ` · ${keys.filter(k => k.status === 'revoked').length} revoked`}
                </span>
              )}
              {dataLoading && <div className="w-3.5 h-3.5 border-2 border-zinc-600 border-t-zinc-300 rounded-full animate-spin" />}
            </div>
          </div>

          {!dataLoading && keys.length === 0 ? (
            <div className="px-5 py-10 text-center text-zinc-500 text-sm">
              No keys yet — generate one above, or connect MCP without a key.
            </div>
          ) : (
            <ul className="divide-y divide-zinc-800">
              {keys.map((k) => (
                <li key={k.id} className={`px-5 py-4 flex items-center gap-4 ${k.status === 'revoked' ? 'opacity-50' : ''}`}>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      {renamingId === k.id ? (
                        <>
                          <input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') saveRename(k.id);
                              else if (e.key === 'Escape') cancelRename();
                            }}
                            onBlur={() => saveRename(k.id)}
                            disabled={renameSaving}
                            maxLength={80}
                            className="text-sm font-medium text-zinc-100 bg-zinc-950 border border-zinc-700 rounded px-2 py-0.5 focus:outline-none focus:border-blue-500 min-w-0 flex-1"
                          />
                          <span className="text-xs text-zinc-500">Enter to save · Esc to cancel</span>
                        </>
                      ) : (
                        <>
                          <span className="text-sm font-medium text-zinc-100">{k.name}</span>
                          {k.status !== 'revoked' && (
                            <button
                              onClick={() => startRename(k)}
                              className="p-1 rounded hover:bg-zinc-800 text-zinc-600 hover:text-zinc-300 transition-colors"
                              title="Rename key"
                            >
                              <Pencil size={12} />
                            </button>
                          )}
                          <span className={`text-xs px-1.5 py-0.5 rounded font-medium border ${
                            k.status === 'active'
                              ? 'bg-green-900/40 text-green-400 border-green-800/40'
                              : k.status === 'revoked'
                              ? 'bg-red-900/30 text-red-400 border-red-800/40'
                              : 'bg-zinc-800 text-zinc-500 border-zinc-700'
                          }`}>{k.status}</span>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-xs text-zinc-500">
                      <code className="font-mono text-zinc-400" title="Prefix only — the full key was shown once at generate">
                        {k.key_prefix}… <span className="font-sans text-zinc-600">prefix</span>
                      </code>
                      <span>Created {formatDate(k.created_at)}</span>
                      {k.last_used_at && <span>Last used {formatDate(k.last_used_at)}</span>}
                      {k.expires_at && <span>Expires {formatDate(k.expires_at)}</span>}
                    </div>
                  </div>
                  {renamingId !== k.id && k.status !== 'revoked' && (
                    <button onClick={() => revokeKey(k.id)}
                      className="p-1.5 rounded hover:bg-red-900/30 text-zinc-600 hover:text-red-400 transition-colors flex-shrink-0"
                      title="Revoke key">
                      <Trash2 size={14} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Usage hint */}
        {keys.length > 0 && (
          <div className="mt-6 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <p className="text-xs text-zinc-500 mb-2 font-medium uppercase tracking-wide">Usage</p>
            <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2">
              <code className="text-xs font-mono text-zinc-300 flex-1">Authorization: Bearer rm_agent_live_…</code>
              <CopyButton text="Authorization: Bearer rm_agent_live_…" />
            </div>
            <p className="text-xs text-zinc-400 mt-3 leading-relaxed">
              <strong className="text-zinc-300">Reading the prefix:</strong> keys from this page are{' '}
              <code className="text-zinc-300 font-mono">rm_agent_live_…</code>.{' '}
              <strong className="text-zinc-300">agent</strong> means this key is in the prepaid / metered API program (scripts, SDK, CLI, and MCP all use the same shape).{' '}
              <strong className="text-zinc-300">live</strong> means production data at{' '}
              <code className="text-zinc-400 font-mono">riskmodels.app</code>. Every key has this one form.
            </p>
            <p className="text-xs text-zinc-500 mt-2">
              The list above shows a <em>prefix</em> only. Curl and OpenBB need the full key, copied when it was generated. OpenBB Workspace: backend URL <code className="text-zinc-400 font-mono">https://riskmodels.app/openbb</code>, header <code className="text-zinc-400 font-mono">X-API-KEY</code>.
            </p>
            <p className="text-xs text-zinc-500 mt-2">
              See the{' '}
              <Link href="/docs/authentication" className="text-blue-400 hover:text-blue-300">Authentication guide</Link>
              {' '}for OAuth2, scopes, and rate limits.
            </p>
          </div>
        )}

        {/* Delete account */}
        <div className="mt-6 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <h2 className="text-sm font-semibold text-zinc-200">Delete account</h2>
          {deleteState === 'done' ? (
            <p className="text-xs text-zinc-400 mt-2 leading-relaxed">
              Request received. Your keys and connector sign-ins are revoked, auto top-up is off, and we will delete your account data within 30 days. A confirmation is on its way to your inbox.
            </p>
          ) : !deleteOpen ? (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <p className="text-xs text-zinc-500 flex-1 min-w-0">
                Revokes every key and connector sign-in now, then deletes your account data within 30 days. Billing records are kept as the law requires.
              </p>
              <button onClick={() => setDeleteOpen(true)} className="text-xs font-medium text-red-400 border border-red-800/50 rounded-lg px-3 py-1.5 hover:bg-red-950/40 transition-colors">
                Delete account…
              </button>
            </div>
          ) : (
            <div className="mt-3 space-y-3">
              <label htmlFor="delete-confirm" className="block text-xs text-zinc-400">
                Type <code className="font-mono text-zinc-200">DELETE</code> to confirm. This can’t be undone once the data is erased.
              </label>
              <input id="delete-confirm" value={deleteTyped} onChange={(e) => setDeleteTyped(e.target.value)} autoComplete="off"
                className="w-full max-w-xs text-sm text-zinc-100 bg-zinc-950 border border-zinc-700 rounded px-2 py-1.5 focus:outline-none focus:border-red-500" />
              <div className="flex flex-wrap items-center gap-3">
                <button onClick={requestAccountDeletion} disabled={deleteTyped !== 'DELETE' || deleteState === 'sending'}
                  className="text-xs font-semibold text-white bg-red-700 rounded-lg px-3 py-1.5 disabled:opacity-40 hover:bg-red-600 transition-colors">
                  {deleteState === 'sending' ? 'Sending…' : 'Delete my account'}
                </button>
                <button onClick={() => { setDeleteOpen(false); setDeleteTyped(''); setDeleteState('idle'); setDeleteError(null); }}
                  className="text-xs text-zinc-400 hover:text-zinc-200">Cancel</button>
              </div>
              {deleteError && <p className="text-red-400 text-xs">{deleteError}</p>}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}

export default function GetKeyPageWrapper() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center">
        <div className="w-5 h-5 border-2 border-zinc-600 border-t-zinc-300 rounded-full animate-spin" />
      </div>
    }>
      <GetKeyPage />
    </Suspense>
  );
}
