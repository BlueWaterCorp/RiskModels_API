import { CONTENT_SIGNAL, DATA_LICENSING_EMAIL } from "@/lib/ai-use-policy.mjs";
import { CANONICAL_SITE_URL } from "@/lib/constants";
import { MARKDOWN_HANDLER_PATH, PUBLIC_PAGE_PATHS, markdownPath } from "@/lib/public-content";

const PUBLIC_RESOURCES = [
  "/api/health",
  "/llms.txt",
  "/llms-full.txt",
  "/openapi.json",
  "/.well-known/agent-manifest.json",
  "/.well-known/mcp.json",
  "/security-master-feed/descriptor.json",
  "/security-master-feed/latest.json",
  "/sitemap.xml",
];

const RESTRICTED_PATHS = [
  "/account", "/admin", "/api/", "/affiliate", "/auth", "/billing", "/email-preferences",
  MARKDOWN_HANDLER_PATH, "/get-key", "/get-api-key", "/keys", "/login", "/oauth", "/openbb/", "/render-snapshot",
  "/security-master-feed/access", "/security-master-feed/confirm", "/security-master-feed/delivery",
  "/security-master-feed/private", "/security-master-feed/unsubscribe", "/workspace",
];

export function GET() {
  const body = [
    "# https://www.robotstxt.org/robotstxt.html",
    `# AI training is not permitted without a licence from Blue Water Macro. Requests: ${DATA_LICENSING_EMAIL}`,
    "User-agent: *",
    `Content-Signal: ${CONTENT_SIGNAL}`,
    ...PUBLIC_PAGE_PATHS.flatMap((path) => [`Allow: ${path}$`, `Allow: ${markdownPath(path)}$`]),
    ...PUBLIC_RESOURCES.map((path) => `Allow: ${path}$`),
    ...RESTRICTED_PATHS.map((path) => `Disallow: ${path}`),
    "",
    `Sitemap: ${CANONICAL_SITE_URL}/sitemap.xml`,
    "",
    "# Machine-readable agent bootstrap (MCP install, curl, optional public MAG7 demo Bearer when enabled):",
    `# ${CANONICAL_SITE_URL}/llms.txt`,
    "",
  ].join("\n");

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=3600",
    },
  });
}
