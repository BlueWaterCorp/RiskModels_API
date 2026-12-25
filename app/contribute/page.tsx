import { publicAlternates } from '@/lib/public-content';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { SectionHead } from '@/components/site/SectionHead';

// Keep content/public-markdown/contribute.md and CONTRIBUTING.md in step with this page.

const REPO = 'https://github.com/BlueWaterCorp/RiskModels_API';

export const metadata: Metadata = {
  alternates: publicAlternates('/contribute'),
  title: 'Contribute',
  description:
    'How to contribute examples, documentation, API specification fixes and bug reports to the public RiskModels repository, and the terms that apply.',
};

function Ext({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="rm-link">
      {children}
    </a>
  );
}

const WORK: Array<[string, string]> = [
  ['Examples', 'Python or TypeScript code that shows how to answer a real question with the API.'],
  ['Documentation', 'Clearer guides, corrections and missing explanations.'],
  ['API specification', 'Better descriptions, fixed types and request samples.'],
  ['Bug reports', 'An issue with the steps to reproduce the problem.'],
];

const STEPS: ReactNode[] = [
  'Pick something that interests you. No one assigns work.',
  'Fork the repository and make your change on a branch.',
  <>
    Add a sign-off line to each commit with <code className="rm-mono">git commit -s</code>. It confirms you have the
    right to share the work, as set out in the{' '}
    <Ext href="https://developercertificate.org/">Developer Certificate of Origin</Ext>.
  </>,
  'Open a pull request that says what changed and why.',
];

const TERMS: Array<[string, ReactNode]> = [
  [
    'Voluntary and unpaid',
    'Contributing is open-source work, not a job, an internship or a contract. It creates no employment relationship and no promise of one.',
  ],
  ['Your time is yours', 'There are no required hours, deadlines, meetings or reports. You can stop whenever you like.'],
  [
    'You keep your copyright',
    'You license what you contribute to everyone under the Apache License 2.0, including its patent license.',
  ],
  [
    'Only share what you may share',
    'Leave out confidential information, and work that belongs to an employer, a school or anyone else unless you have their permission.',
  ],
  [
    'You get credit',
    'Merged work shows your name in the project history. You may describe yourself as an open-source contributor to RiskModels.',
  ],
  ['We decide what to merge', 'We may decline a contribution or take time to review it.'],
  [
    'The license covers code and documentation',
    <>
      RiskModels data and the hosted API stay under the <Ext href={`${REPO}/blob/main/API_TERMS.md`}>API Terms</Ext>,
      and the license gives no right to use the RiskModels name as your own.
    </>,
  ],
];

export default function ContributePage() {
  return (
    <div className="rm-page pb-12">
      <header className="pb-4 pt-8 sm:pt-10">
        <p className="rm-label">Contribute</p>
        <h1 className="rm-h1 mt-4 max-w-3xl">Contribute to RiskModels</h1>
        <p className="rm-lede mt-4 max-w-2xl">
          RiskModels splits US stock and portfolio returns into market, sector, subsector and stock-specific parts. The
          public repository is open source under the Apache License 2.0, except where a folder states its own license.
          Anyone is welcome to improve it.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <a href={REPO} target="_blank" rel="noopener noreferrer" className="rm-btn">
            Open the repository
          </a>
          <a href={`${REPO}/issues`} target="_blank" rel="noopener noreferrer" className="rm-btn-ghost">
            Report a bug
          </a>
        </div>
      </header>

      <section className="rm-section" aria-labelledby="work">
        <SectionHead n="01" label="Work" title="What you can work on" id="work">
          <p>
            The Python SDK is open source too, but it is not open for contributions yet. This page will say so when it
            is.
          </p>
        </SectionHead>
        <dl className="mt-6 grid gap-x-8 gap-y-5 sm:grid-cols-2">
          {WORK.map(([name, body]) => (
            <div key={name}>
              <dt className="font-medium text-ink">{name}</dt>
              <dd className="mt-1 text-ink-muted">{body}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="rm-section" aria-labelledby="how">
        <SectionHead n="02" label="Steps" title="How to contribute" id="how" />
        <ol className="mt-6 max-w-2xl list-decimal space-y-3 pl-5 text-ink-muted marker:text-ink">
          {STEPS.map((step, i) => (
            <li key={i} className="pl-1">
              {step}
            </li>
          ))}
        </ol>
      </section>

      <section className="rm-section" aria-labelledby="terms">
        <SectionHead n="03" label="Terms" title="The terms, in plain words" id="terms" />
        <dl className="mt-6 max-w-3xl space-y-5">
          {TERMS.map(([name, body]) => (
            <div key={name}>
              <dt className="font-medium text-ink">{name}</dt>
              <dd className="mt-1 text-ink-muted">{body}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="rm-section" aria-labelledby="research">
        <SectionHead n="04" label="Research" title="Your own research" id="research">
          <p>
            You can also use RiskModels in your own research and publish it under your own name. The work is yours, and
            you don&apos;t need our approval, as long as you stay within the{' '}
            <Ext href={`${REPO}/blob/main/API_TERMS.md`}>API Terms</Ext>.
          </p>
        </SectionHead>
      </section>

      <section className="rm-section" aria-labelledby="questions">
        <SectionHead n="05" label="Questions" title="Ask us" id="questions">
          <p>
            <Ext href={`${REPO}/issues`}>Open an issue on GitHub</Ext> or write to{' '}
            <a href="mailto:service@riskmodels.app" className="rm-link">
              service@riskmodels.app
            </a>
            . The{' '}
            <Link href="/docs" className="rm-link">
              documentation
            </Link>{' '}
            is the best place to start reading.
          </p>
        </SectionHead>
      </section>
    </div>
  );
}
