import { CANONICAL_SITE_URL } from "@/lib/constants";
import { docsNavSlugs } from "@/lib/docs-nav";

// Maintain the matching Markdown files in content/public-markdown when editing these pages.
export const STATIC_PUBLIC_PAGES = {
  "/": "home",
  "/api-docs.html": "api-docs",
  "/api-reference": "api-reference",
  "/cli": "cli",
  "/cohorts": "cohorts",
  "/compare/barra-axioma": "comparison",
  "/contribute": "contribute",
  "/demo/chatgpt": "chatgpt-demo",
  "/docs": "docs",
  "/for-agents": "for-agents",
  "/installation": "installation",
  "/legal": "legal",
  "/legal/feed-terms": "feed-terms",
  "/pricing": "pricing",
  "/privacy": "privacy",
  "/security-master-feed": "security-master-feed",
  "/snapshots": "snapshots",
  "/status": "status",
} as const;

const docPaths = docsNavSlugs().map((slug) => `/docs/${slug}`);
export const PUBLIC_PAGE_PATHS = [...Object.keys(STATIC_PUBLIC_PAGES), ...docPaths];
const publicPages = new Set(PUBLIC_PAGE_PATHS);

export function isPublicPage(pathname: string): boolean {
  return publicPages.has(pathname);
}

export function markdownPath(pathname: string): string {
  return `${pathname}.md`;
}

export function publicAlternates(pathname: string) {
  return {
    canonical: `${CANONICAL_SITE_URL}${pathname}`,
    types: { "text/markdown": `${CANONICAL_SITE_URL}${markdownPath(pathname)}` },
  };
}

export const MARKDOWN_HANDLER_PATH = "/markdown-export";

export function markdownRoutePath(pathname: string): string {
  return pathname === "/" ? MARKDOWN_HANDLER_PATH : `${MARKDOWN_HANDLER_PATH}${pathname}`;
}
