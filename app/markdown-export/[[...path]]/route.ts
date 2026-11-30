import { publicMarkdown } from "@/lib/public-markdown";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path?: string[] }> };

export async function GET(_request: Request, { params }: Context) {
  const { path = [] } = await params;
  const document = await publicMarkdown(`/${path.join("/")}`);
  return new Response(document?.body ?? "Not found\n", {
    status: document ? 200 : 404,
    headers: { "Content-Type": "text/markdown; charset=utf-8", Vary: "Accept" },
  });
}
