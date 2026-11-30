import { publicAlternates } from '@/lib/public-content';
import { getDocBySlug, getAllDocSlugs } from '@/lib/mdx';
import CopyPythonSnippet from '@/components/docs/CopyPythonSnippet';
import CopyInline from '@/components/docs/CopyInline';
import { MDXRemote } from 'next-mdx-remote/rsc';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { notFound } from 'next/navigation';

// Unknown slugs 404 at the router (real HTTP 404), not after the stream starts.
export const dynamicParams = false;

export async function generateStaticParams() {
  return getAllDocSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const doc = await getDocBySlug(slug);

  if (!doc) {
    return { title: 'Not Found' };
  }

  return {
    title: doc.meta.title,
    description: doc.meta.description,
    // Self-canonical. These pages are in the sitemap but emitted no canonical
    // at all, so any query-string or trailing-slash variant Google reached
    // competed with the clean URL. Resolves against metadataBase in layout.tsx.
    //
    // Deliberately NOT cross-domain. /docs/methodology points readers to
    // riskmodels.org/methodology as the canonical home of the model spec, but
    // it is a pointer with its own content (what stays in the API docs, how the
    // L* rule maps onto API surfaces) — canonicalling it to .org would ask
    // Google to drop a page that is not a duplicate. The .org relationship is
    // expressed in prose and a link, which is the correct signal here.
    alternates: publicAlternates(`/docs/${slug}`),
  };
}

export default async function DocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const doc = await getDocBySlug(slug);

  if (!doc) {
    notFound();
  }

  return (
    <article className="prose prose-invert max-w-none prose-headings:font-bold prose-h1:text-4xl prose-h2:text-2xl prose-h2:mt-10 prose-h2:mb-4 prose-h3:text-xl prose-h3:mt-6 prose-p:text-zinc-400 prose-a:text-primary hover:prose-a:text-primary/80 prose-code:text-zinc-200 prose-code:bg-zinc-900 prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded prose-pre:bg-zinc-900 prose-pre:border prose-pre:border-zinc-800 prose-table:border-zinc-800 prose-th:border-zinc-700 prose-td:border-zinc-800 prose-hr:border-zinc-800 prose-hr:my-10 [&_:not(pre)>code]:[overflow-wrap:anywhere] [&_a]:[overflow-wrap:anywhere]">
      <MDXRemote
        source={doc.content}
        components={{
          CopyPythonSnippet,
          CopyInline,
          // Wide tables scroll inside their own box instead of widening the page.
          table: (props) => (
            <div className="overflow-x-auto">
              <table {...props} />
            </div>
          ),
        }}
        options={{
          mdxOptions: {
            remarkPlugins: [remarkMath, remarkGfm],
            rehypePlugins: [[rehypeKatex, { output: 'html', throwOnError: false, strict: false }]],
          },
        }}
      />
    </article>
  );
}
