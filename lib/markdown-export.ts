import { createProcessor } from "@mdx-js/mdx";
import type { Nodes } from "mdast";
import type { MdxJsxAttribute, MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { CANONICAL_SITE_URL } from "@/lib/constants";

const parser = createProcessor({ remarkPlugins: [remarkMath, remarkGfm] });
type Edit = { start: number; end: number; text: string };
type Element = MdxJsxFlowElement | MdxJsxTextElement;

function absolutePublicUrl(href: string, path: string): string {
  return new URL(href, `${CANONICAL_SITE_URL}${path}`).href;
}

function html(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function attribute(node: Element, name: string): string | undefined {
  const attr = node.attributes.find((item): item is MdxJsxAttribute => item.type === "mdxJsxAttribute" && item.name === name);
  return typeof attr?.value === "string" ? attr.value : undefined;
}

function literal(expression: string): string {
  const match = /^(['"])([\s\S]*)\1$/.exec(expression.trim());
  if (!match) throw new Error("Expected a literal string in public MDX");
  return match[2].replace(/\\(['"\\])/g, "$1");
}

function closingAngle(source: string, start: number): number {
  let quote = "";
  let braces = 0;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (braces && char === "\\") i += 1;
      else if (char === quote) quote = "";
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "{") braces += 1;
    else if (char === "}") braces -= 1;
    else if (char === ">" && !braces) return i + 1;
  }
  throw new Error("Unclosed tag in public MDX");
}

function rewriteLink(source: string, node: Extract<Nodes, { type: "link" | "definition" }>, start: number, end: number, url: string): Edit | undefined {
  if (url === node.url) return;
  const prefix = node.type === "definition"
    ? /^\[(?:\\.|[^\]])+\]:\s*/
    : /^\]\(\s*/;
  const from = node.type === "definition" ? start : node.children.at(-1)?.position?.end.offset ?? start + 1;
  const match = prefix.exec(source.slice(from, end));
  if (!match) return;
  const urlStart = from + match[0].length;
  if (source[urlStart] === "<") {
    return { start: urlStart + 1, end: source.indexOf(">", urlStart + 1), text: url };
  }
  let cursor = urlStart;
  let depth = 0;
  for (; cursor < end; cursor += 1) {
    const char = source[cursor];
    if (/\s/.test(char) || (char === ")" && depth === 0)) break;
    if (char === "\\") cursor += 1;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
  }
  return { start: urlStart, end: cursor, text: /[()]/.test(url) ? `<${url}>` : url };
}

function figure(url: string, alt?: string | null, caption?: string | null) {
  return [...new Set([caption, alt].filter(Boolean)), `[Image](<${url}>)`].join(" — ");
}

// Edit only links, figures and MDX constructs. The remaining source keeps its original formatting.
export function exportMdx(source: string, path: string): string {
  const tree = parser.parse(source);
  const edits: Edit[] = [];
  const definitions = new Map(tree.children.flatMap((node) => node.type === "definition" ? [[node.identifier, node] as const] : []));
  const url = (href: string) => absolutePublicUrl(href, path);

  function visit(node: Nodes) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      const replace = (text: string) => edits.push({ start, end, text });
      if (node.type === "link" || node.type === "definition") {
        if (node.url) {
          const edit = rewriteLink(source, node, start, end, url(node.url));
          if (edit) edits.push(edit);
        }
      } else if (node.type === "image" || node.type === "imageReference") {
        const image = node.type === "image" ? node : definitions.get(node.identifier);
        if (image) replace(figure(url(image.url), node.alt, image.title));
      } else if (node.type === "mdxTextExpression" || node.type === "mdxFlowExpression") {
        replace(/^\s*\/\*[\s\S]*\*\/\s*$/.test(node.value) ? "" : literal(node.value));
      } else if (node.type === "inlineCode") {
        const raw = source.slice(start, end);
        const rendered = raw.replace(/\{(['"])(\{[a-z_]+\})\1\}/gi, "$2");
        if (raw !== rendered) replace(rendered);
      } else if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
        const { name } = node;
        const href = attribute(node, "href");
        if (name === "CopyInline" || name === "svg") {
          replace("");
          return;
        }
        if (name === "CopyPythonSnippet") {
          replace(`<code>${html(attribute(node, "code") ?? "")}</code>`);
          return;
        }
        if (name === "img") {
          const src = attribute(node, "src");
          if (src) {
            const details = [attribute(node, "title"), attribute(node, "alt")].filter(Boolean).map((part) => html(part!));
            replace([...new Set(details), `<a href="${html(url(src))}">Image</a>`].join(" — "));
          }
          return;
        }
        if (!name || !/^(a|br|code|div|em|figure|figcaption|h[1-6]|p|span|strong|table|tbody|td|th|thead|tr)$/.test(name)) {
          throw new Error(`Unsupported JSX element in public MDX: ${name}`);
        }
        const id = attribute(node, "id");
        const opening = `<${name}${href ? ` href="${html(url(href))}"` : ""}${id ? ` id="${html(id)}"` : ""}>`;
        edits.push({ start, end: closingAngle(source, start), text: opening });
      }
    }
    if ("children" in node) node.children.forEach(visit);
  }

  visit(tree);
  let result = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + text + result.slice(end);
  }
  return result;
}
