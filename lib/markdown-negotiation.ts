export function prefersMarkdown(accept: string | null): boolean {
  if (!accept) return false;

  const weights = new Map<string, number>();
  for (const range of accept.split(",")) {
    const [type, ...params] = range.toLowerCase().split(";");
    const q = params.map((param) => /^\s*q\s*=\s*(\S+)\s*$/.exec(param)?.[1]).find((value) => value !== undefined);
    const weight = q === undefined ? 1 : Number(q);
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) continue;
    const mediaType = type.trim();
    weights.set(mediaType, Math.max(weights.get(mediaType) ?? 0, weight));
  }

  const markdown = weights.get("text/markdown") ?? 0;
  const html = weights.get("text/html") ?? weights.get("text/*") ?? weights.get("*/*") ?? 0;
  return markdown > 0 && markdown >= html;
}
