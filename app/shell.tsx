'use client';
import type { ReactNode } from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowRight,
  Award,
  BadgeCheck,
  BriefcaseBusiness,
  Check,
  ChevronRight,
  CircleOff,
  FileText,
  History,
  Inbox,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import {
  CONTEXT_PAGE_LINKS,
  PORTFOLIO_PAGE_LINKS,
  PRIMARY_PAGE_LINKS,
  QUEUE_FILTERS,
  pageIsCurrent,
  queueHref,
  type ShellPage,
} from '../lib/nav';
import { Lockup } from './lockup';

const queueIcons = {
  Held: Inbox,
  Ready: Check,
  Submitted: ShieldCheck,
  'Live loop': BriefcaseBusiness,
  Skip: ArrowRight,
  Offer: Award,
  Accepted: BadgeCheck,
  Closed: CircleOff,
  All: History,
} as const;

const pageIcons = {
  '/': Inbox,
  '/applications': BriefcaseBusiness,
  '/profile': FileText,
  '/track': Activity,
  '/advanced': Settings2,
} as const;

function ShellNav({ current }: { current: ShellPage }) {
  const pageLink = (
    item:
      | (typeof PRIMARY_PAGE_LINKS)[number]
      | (typeof PORTFOLIO_PAGE_LINKS)[number]
      | (typeof CONTEXT_PAGE_LINKS)[number],
  ) => {
    const Icon = pageIcons[item.href];
    const active = pageIsCurrent(current, item.page);
    return (
      <Link
        aria-current={active ? 'page' : undefined}
        className={'nav nav-page' + (active ? ' active' : '')}
        href={item.href}
        key={item.href}
      >
        <Icon size={18} />
        {item.label}
        <ChevronRight className="nav-end" size={14} />
      </Link>
    );
  };
  return (
    <>
      <fieldset aria-describedby="nav-screens-hint" className="navset">
        <legend className="navlabel" id="nav-screens-label">
          Screens
        </legend>
        <p className="navhint" id="nav-screens-hint">
          Runtime is the selected-job loop. Tracker is the portfolio.
        </p>
        {PRIMARY_PAGE_LINKS.map(pageLink)}
      </fieldset>
      {current !== 'track' ? (
        <fieldset aria-describedby="nav-queue-hint" className="navset">
          <legend className="navlabel" id="nav-queue-label">
            Tracker lists
          </legend>
          <p className="navhint" id="nav-queue-hint">
            Opens Tracker and shows that job list.
          </p>
          {QUEUE_FILTERS.map((item) => {
            const Icon = queueIcons[item.value];
            return (
              <Link
                className="nav nav-filter"
                href={queueHref(item.value)}
                key={item.value}
              >
                <Icon size={18} />
                {item.label}
                <ChevronRight className="nav-end" size={14} />
              </Link>
            );
          })}
        </fieldset>
      ) : null}
      <fieldset aria-describedby="nav-outcomes-hint" className="navset">
        <legend className="navlabel" id="nav-outcomes-label">
          Outcomes
        </legend>
        <p className="navhint" id="nav-outcomes-hint">
          Applications is a Runtime exit. Record what happened after you
          submitted. This is not the draft review step.
        </p>
        {PORTFOLIO_PAGE_LINKS.map(pageLink)}
      </fieldset>
      <fieldset aria-describedby="nav-context-hint" className="navset">
        <legend className="navlabel" id="nav-context-label">
          Reusable context
        </legend>
        <p className="navhint" id="nav-context-hint">
          Optional facts and experimental tools. Not required to add a job.
        </p>
        {CONTEXT_PAGE_LINKS.map(pageLink)}
      </fieldset>
    </>
  );
}

export function ProductShell({
  current,
  children,
}: {
  current: ShellPage;
  children: ReactNode;
}) {
  return (
    <div className="shell">
      <a className="skip" href="#workspace-main">
        Skip to main content
      </a>
      <aside className="sidebar">
        <Link className="brand" href="/">
          <Lockup />
        </Link>
        <ShellNav current={current} />
        <div className="sidebottom">
          <p>External agents apply under your permissions.</p>
          <p>
            <Link href="/privacy">How Relay uses your data</Link>
          </p>
        </div>
      </aside>
      <main className="productpage" id="workspace-main">
        {children}
      </main>
    </div>
  );
}
