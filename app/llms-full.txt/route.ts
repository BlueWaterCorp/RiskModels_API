import { AI_USE_NOTE } from "@/lib/ai-use-policy.mjs";
import { CANONICAL_SITE_URL } from "@/lib/constants";
import { getCoverageFacts } from "@/lib/dal/coverage-facts";
import { buildLlmsFullTxt } from "@/lib/llms-txt";
import { markdownCorpus } from "@/lib/public-markdown";

export const dynamic = "force-static";
export const revalidate = 86400;

export async function GET() {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || CANONICAL_SITE_URL;
  const [facts, pages] = await Promise.all([getCoverageFacts().catch(() => null), markdownCorpus(revalidate)]);
  const reference = buildLlmsFullTxt(appUrl, facts).trimEnd();
  const body = reference.replace("\n## Access options", `\n${AI_USE_NOTE}\n\n## Access options`);
  const entries = pages.map(({ canonical, body }) => `${canonical}\n\n${body.trimEnd()}`);

  return new Response([body, "## Public Markdown pages", ...entries, ""].join("\n\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
