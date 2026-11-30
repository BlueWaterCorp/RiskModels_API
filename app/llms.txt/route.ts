import { AI_USE_NOTE } from "@/lib/ai-use-policy.mjs";
import { CANONICAL_SITE_URL } from "@/lib/constants";
import { getDocsList } from "@/lib/mdx";
import { isPublicPage, markdownPath, STATIC_PUBLIC_PAGES } from "@/lib/public-content";
import { buildLlmsTxt } from "@/lib/llms-txt";
import { getCoverageFacts } from "@/lib/dal/coverage-facts";

export const dynamic = "force-dynamic";

export async function GET() {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || CANONICAL_SITE_URL;
  const facts = await getCoverageFacts().catch(() => null);
  const markdownLink = (label: string, path: string) => `- [${label}](${CANONICAL_SITE_URL}${markdownPath(path)})`;
  const pages = Object.keys(STATIC_PUBLIC_PAGES).map((path) => markdownLink(markdownPath(path), path));
  const docs = getDocsList().flatMap(({ title, slug }) => {
    const path = `/docs/${slug}`;
    return isPublicPage(path) ? [markdownLink(title, path)] : [];
  });
  const body = [
    buildLlmsTxt(appUrl, facts).trimEnd(),
    AI_USE_NOTE,
    "## Public Markdown pages",
    [`- [Full reference and public page corpus](${CANONICAL_SITE_URL}/llms-full.txt)`, ...pages, ...docs].join("\n"),
    "",
  ].join("\n\n");
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=300",
    },
  });
}
