import { ExternalLink } from 'lucide-react';
import type { DashboardUpdateDiff, DashboardUpdateTarget } from '../../../shared/dashboardUpdate';

function dashboardLink(target: DashboardUpdateTarget) {
  try {
    const url = new URL(target.url);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      && !url.search && !url.hash && url.pathname === `/dashboards/${encodeURIComponent(target.identifier)}`) return url;
  } catch {
    // A malformed history record cannot supply a link for the operator.
  }
}

export function DashboardUpdateTargetCard({ target, instance, linkLabel = 'Open current dashboard' }: {
  target: DashboardUpdateTarget;
  instance?: string;
  linkLabel?: string;
}) {
  const url = dashboardLink(target);
  const label = instance || url?.host;
  return (
    <section className="rounded-card border border-border bg-surface-secondary p-4 text-sm" aria-label="Existing production dashboard">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-xs font-semibold text-omni-800">Production{label && ` · ${label}`}</p>
          <h3 className="mt-1 break-words font-semibold text-content-primary">{target.name}</h3>
          <p className="mt-0.5 break-words text-xs text-content-secondary">{target.folder || 'Folder details unavailable'}</p>
        </div>
        {url && <a href={url.href} target="_blank" rel="noopener noreferrer" className="btn-secondary btn-sm">
          {linkLabel} <ExternalLink size={13} aria-hidden="true" />
        </a>}
      </div>
      <p className="mt-3 break-all font-mono text-xs text-content-secondary">{url?.href || 'Dashboard link unavailable'}</p>
      {url && target.stableDocumentId && <p className="mt-1 break-all text-xs text-content-secondary">
        Embed path to preserve · <code>{url.pathname}</code>
      </p>}
      <dl className="mt-3 grid gap-2 border-t border-border pt-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
        {[
          ['Dashboard identifier', target.identifier],
          ['Stable document ID', target.stableDocumentId],
          ['Connection', target.connectionId],
          ['Model', target.modelId],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="font-semibold text-content-secondary">{label}</dt>
            <dd className="mt-1 break-all text-content-primary">{value || 'Unavailable'}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function DashboardUpdateTile({ diff, tileKey }: { diff: DashboardUpdateDiff; tileKey: string }) {
  const tile = diff.tiles?.find(item => item.key === tileKey);
  const title = tile?.before && tile.after && tile.before !== tile.after
    ? `${tile.before} → ${tile.after}` : tile?.after || tile?.before;
  return (
    <span>
      {title ? <>{title} <span className="text-xs text-content-secondary">({tileKey})</span></> : tileKey}
      {tile && tile.changes.length > 0 && <span className="block text-xs text-content-secondary">{tile.changes.join(' · ')}</span>}
    </span>
  );
}

function Changes({ label, diff, group }: { label: string; diff: DashboardUpdateDiff; group: 'added' | 'changed' | 'retained' | 'removed' }) {
  const items = diff[group];
  const removal = group === 'removed';
  const title = <span className={removal && items.length ? 'font-semibold text-red-700' : 'font-semibold text-content-primary'}>{items.length} {items.length === 1 ? label : label + 's'}</span>;
  if (!items.length) return <p>{title}</p>;
  return (
    <details open={removal}>
      <summary className="cursor-pointer">{title}</summary>
      <ul className="mt-1 max-h-52 list-disc space-y-1 overflow-auto pl-5">
        {items.map(item => <li key={item} className="break-words"><DashboardUpdateTile diff={diff} tileKey={item} /></li>)}
      </ul>
    </details>
  );
}

export function DashboardUpdateReview({ diff }: { diff: DashboardUpdateDiff }) {
  const blockers = [...new Set(diff.blockers)];
  const warnings = [...new Set(diff.warnings)].filter(row => !blockers.includes(row));
  return (
    <div className="space-y-4 text-sm leading-6 text-content-secondary">
      <div className="grid gap-4 lg:grid-cols-2">
        <section>
          <h3 className="mb-2 font-semibold text-content-primary">What changes</h3>
          <Changes label="addition" diff={diff} group="added" />
          <Changes label="edit" diff={diff} group="changed" />
          <Changes label="removal" diff={diff} group="removed" />
          {diff.sections.length > 0 && <p className="mt-1 break-words">Affected sections · {diff.sections.join(', ')}</p>}
        </section>
        <section>
          <h3 className="mb-2 font-semibold text-content-primary">What stays the same</h3>
          <p>Production dashboard URL, title, folder, theme, connection, model and access settings.</p>
          {diff.retained.length > 0 && <Changes label="retained production-only tile" diff={diff} group="retained" />}
        </section>
      </div>
      <section className="border-t border-border pt-3">
        <h3 className="font-semibold text-content-primary">Needs attention</h3>
        {blockers.length > 0 && (
          <div role="alert" className="mt-2 rounded-card border border-red-200 bg-red-50 p-3 text-red-800">
            <p className="font-semibold">Resolve these issues before preparing a draft.</p>
            <ul className="list-disc pl-5">{blockers.map(item => <li key={item} className="break-words">{item}</li>)}</ul>
          </div>
        )}
        {warnings.length > 0 && <ul className="mt-2 list-disc rounded-card border border-amber-200 bg-amber-50 py-2 pl-7 pr-3 text-amber-950">
          {warnings.map(item => <li key={item} className="break-words">{item}</li>)}
        </ul>}
        {!warnings.some(item => /embed/i.test(item)) && <p className="mt-1">Check the original embed, filter parameters, navigation and restricted viewer access in the application separately.</p>}
      </section>
    </div>
  );
}
