import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ArrowLeft, ArrowRight, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { ComboBox } from '../ui/ComboBox';
import { StatusChip } from '../ui/StatusChip';
import { dashboardUpdates } from '../../services/dashboardUpdates';
import { ApiError } from '../../services/omniApi';
import { onVaultChanged, onVaultLocked } from '../../services/vaultEvents';
import type { InstanceDocument, SavedInstancePublic } from '../../services/opsConsole';
import type { DashboardUpdateInput, DashboardUpdatePreview, DashboardUpdateReceipt, DashboardUpdateTarget } from '../../../shared/dashboardUpdate';
import { DashboardUpdateReview, DashboardUpdateTargetCard, DashboardUpdateTile } from './DashboardUpdateReview';

type Source = { instance: SavedInstancePublic; document: InstanceDocument; connectionId: string; url: string };
type RenderSteps = (step: 1 | 2 | 3, back: () => void, locked?: boolean) => ReactNode;
type UpdateScope = Pick<DashboardUpdateInput, 'sourceInstanceId' | 'targetInstanceId'>;
type StatusProps = {
  initial: DashboardUpdateReceipt;
  onChange?: (receipt: DashboardUpdateReceipt) => void;
  onBack?: () => void;
};

const STATUS = {
  preparing: ['in_progress', 'Preparing draft'],
  draft: ['info', 'Draft ready · Live dashboard unchanged'],
  publishing: ['in_progress', 'Publishing'],
  verified: ['success', 'Published and verified'],
  unverified: ['warning', 'Published · verification incomplete'],
  unknown: ['warning', 'Outcome unknown'],
  conflict: ['failed', 'Update blocked'],
  closed: ['skipped', 'Review closed'],
} as const;

function StepHeading({ children }: { children: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [children]);
  return <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold text-content-primary">{children}</h2>;
}

// Cancel reads when the selection changes. A write already dispatched may still
// finish on the server, so recovery uses the same review ID and never replays it.
function useUpdateRequest() {
  const active = useRef<AbortController | null>(null);
  const invalid = useRef(false);
  const [expired, setExpired] = useState(false);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    invalid.current = false;
    const invalidate = () => {
      invalid.current = true;
      active.current?.abort();
      setExpired(true);
    };
    const stopLocked = onVaultLocked(invalidate);
    const stopChanged = onVaultChanged(invalidate);
    return () => {
      invalid.current = true;
      active.current?.abort();
      stopLocked();
      stopChanged();
    };
  }, []);

  function cancel() {
    active.current?.abort();
    active.current = null;
    setPending('');
    setError('');
  }

  async function run<T>(label: string, request: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void, uncertain?: (message: string) => void) {
    if (active.current || invalid.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(label);
    setError('');
    try {
      const value = await request(controller.signal);
      if (!controller.signal.aborted && active.current === controller) accept(value);
    } catch (failure) {
      if (controller.signal.aborted || active.current !== controller) return;
      const message = failure instanceof Error ? failure.message : 'The dashboard request could not be confirmed.';
      const rejected = failure instanceof ApiError && [400, 401, 403, 404, 409, 422].includes(failure.status);
      if (uncertain && !rejected) uncertain(message);
      else setError(message);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending('');
      }
    }
  }

  const feedback = expired ? (
    <p role="alert" className="card p-4 text-sm text-amber-900">Saved credentials changed. Reopen <Link to="/history" className="underline">History</Link> to verify any attempted update.</p>
  ) : pending ? (
    <p role="status" className="flex items-center gap-2 text-sm text-content-secondary"><Loader2 size={15} aria-hidden="true" className="motion-safe:animate-spin" />{pending}</p>
  ) : error ? <p role="alert" className="break-words rounded-card border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p> : null;
  return { run, cancel, feedback, expired, busy: Boolean(pending), error };
}

function sameDashboard(actual: DashboardUpdateTarget, expected: DashboardUpdateTarget) {
  return actual.identifier === expected.identifier && actual.url === expected.url
    && (!expected.stableDocumentId || actual.stableDocumentId === expected.stableDocumentId);
}

function checkReceipt(actual: DashboardUpdateReceipt, expected: DashboardUpdatePreview, scope: UpdateScope) {
  if (actual.id !== expected.id || actual.targetInstanceId !== scope.targetInstanceId || !sameDashboard(actual.target, expected.target)
    || actual.sourceInstanceId !== scope.sourceInstanceId || !sameDashboard(actual.source, expected.source)
    || Boolean(actual.restoring) !== Boolean(expected.restoring)) {
    throw new Error('The deployment record did not match the reviewed dashboard. Check the original target in History.');
  }
  return actual;
}

function uncertainReceipt(preview: DashboardUpdatePreview, scope: UpdateScope, message: string): DashboardUpdateReceipt {
  return {
    ...preview, sourceInstanceId: scope.sourceInstanceId, targetInstanceId: scope.targetInstanceId,
    status: 'unknown', canRestore: false, canPublish: false, updatedAt: Date.now(), message,
  };
}

function checkPreview(next: DashboardUpdatePreview, input: DashboardUpdateInput, source: Source, destination: SavedInstancePublic) {
  const targetId = input.targetIdentifier.includes('://')
    ? new URL(input.targetIdentifier).pathname.replace(/\/$/, '').split('/').pop() : input.targetIdentifier;
  if (!next.id || !next.target.stableDocumentId || next.restoring || Boolean(next.includeDescription) !== Boolean(input.includeDescription)
    || next.source.identifier !== input.sourceIdentifier || next.source.connectionId !== input.sourceConnectionId
    || next.source.url !== source.url || next.target.identifier !== targetId
    || next.target.url !== `${new URL(destination.baseUrl).origin}/dashboards/${targetId}`
    || next.diff.removed.length !== input.removeKeys.length || next.diff.removed.some(key => !input.removeKeys.includes(key))) {
    throw new Error('The review did not match the selected dashboards or requested removals. Check the destination again.');
  }
  return next;
}

function TargetPicker({ source, destination, onReview }: {
  source: Source;
  destination: SavedInstancePublic;
  onReview: (preview: DashboardUpdatePreview) => void;
}) {
  const request = useUpdateRequest();
  const [reference, setReference] = useState('');
  const [includeDescription, setIncludeDescription] = useState(false);
  const [catalog, setCatalog] = useState<DashboardUpdateTarget[]>();
  const [suggested, setSuggested] = useState(new Set<string>());
  const selected = catalog?.find(row => row.identifier === reference.trim());

  function browse() {
    void request.run('Loading production dashboards…', async signal => {
      const [targets, history] = await Promise.all([
        dashboardUpdates.targets(destination.id, signal),
        dashboardUpdates.history(signal).catch(() => []),
      ]);
      const matches = history.filter(row => row.status === 'verified' && !row.restoring
        && row.sourceInstanceId === source.instance.id && row.source.identifier === source.document.identifier && row.source.url === source.url
        && row.source.connectionId === source.connectionId && row.targetInstanceId === destination.id);
      const verified = new Set(targets.filter(target => matches.some(row => sameDashboard(target, row.target))).map(target => target.identifier));
      targets.sort((a, b) => Number(verified.has(b.identifier)) - Number(verified.has(a.identifier))
        || a.name.localeCompare(b.name) || a.folder.localeCompare(b.folder));
      return { targets, verified };
    }, ({ targets, verified }) => {
      setCatalog(targets);
      setSuggested(verified);
    });
  }

  function review() {
    if (!reference.trim()) return;
    const input: DashboardUpdateInput = {
      sourceInstanceId: source.instance.id, sourceConnectionId: source.connectionId, sourceIdentifier: source.document.identifier,
      targetInstanceId: destination.id, targetIdentifier: reference.trim(), removeKeys: [], includeDescription,
    };
    void request.run('Comparing published dashboards…', async signal => {
      if (/[?#@]/.test(input.targetIdentifier)) throw new Error('Use the plain dashboard URL without credentials or query parameters, or paste the dashboard identifier.');
      const next = checkPreview(await dashboardUpdates.preview(input, signal), input, source, destination);
      if (selected && !sameDashboard(next.target, selected)) throw new Error('The selected dashboard changed. Browse again to confirm its identifier.');
      return next;
    }, onReview);
  }

  if (request.expired) return request.feedback;
  return (
    <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); review(); }}>
      <div className="flex flex-wrap items-end gap-3">
        <label className="min-w-0 flex-1 basis-64 text-sm font-semibold text-content-primary">
          Production dashboard link or identifier
          <input className="input-field mt-1.5 w-full" autoComplete="off" disabled={request.busy} value={reference}
            placeholder="Paste a dashboard link or identifier" onChange={event => { request.cancel(); setReference(event.target.value); }} />
        </label>
        <button type="button" className="btn-secondary" onClick={browse} disabled={request.busy}>
          {catalog ? 'Refresh dashboards' : 'Browse production dashboards'}
        </button>
      </div>
      {catalog && <ComboBox
        options={catalog.map(row => ({
          value: row.identifier, label: row.name, showValue: true,
          subtitle: `${suggested.has(row.identifier) ? 'Previously verified · ' : ''}${row.folder || 'Folder unavailable'}`,
        }))}
        value={selected?.identifier || ''} allowFreeText={false} disabled={request.busy}
        onChange={value => { request.cancel(); setReference(value); }} optionLayout="stacked" maxVisibleOptions={50}
        ariaLabel="Search production dashboards by title or folder" placeholder="Search by title or folder"
        emptyLabel="No matching production dashboards" />}
      {selected && <DashboardUpdateTargetCard target={selected} instance={destination.label} />}
      <label className="flex items-start gap-2 text-sm text-content-secondary">
        <input type="checkbox" className="mt-1 accent-omni-600" disabled={request.busy} checked={includeDescription}
          onChange={event => setIncludeDescription(event.target.checked)} />
        Include the source description. A blank source description clears the destination description.
      </label>
      <p className="text-xs leading-5 text-content-secondary">Use a normal dashboard address without sign-in parameters. OmniKit checks the dashboard’s current connection and model before preparing any changes.</p>
      {request.feedback}
      <div className="flex flex-wrap justify-end gap-2">
        {request.busy && <button type="button" className="btn-secondary" onClick={request.cancel}>Cancel check</button>}
        <button type="submit" className="btn-primary" disabled={request.busy || !reference.trim()}>Review package <ArrowRight size={15} aria-hidden="true" /></button>
      </div>
    </form>
  );
}

export function DashboardUpdateFlow({ source, destinations, operationChoice, renderSteps, onBack }: {
  source?: Source;
  destinations: SavedInstancePublic[];
  operationChoice: ReactNode;
  renderSteps: RenderSteps;
  onBack: () => void;
}) {
  const [destinationId, setDestinationId] = useState('');
  const [preview, setPreview] = useState<DashboardUpdatePreview>();
  const [receipt, setReceipt] = useState<DashboardUpdateReceipt>();
  const destination = destinations.find(row => row.id === destinationId);

  if (receipt) return (
    <div className="space-y-5">
      {renderSteps(3, onBack)}
      <section className="card space-y-4 p-5">
        <StepHeading>Deploy and track</StepHeading>
        <DashboardUpdateStatus initial={receipt} onBack={onBack} />
      </section>
    </div>
  );

  if (source && destination && preview) {
    const scope = { sourceInstanceId: source.instance.id, targetInstanceId: destination.id };
    return (
      <ReviewDraft initial={preview} scope={scope} instanceLabel={destination.label} renderSteps={renderSteps}
        onBack={() => setPreview(undefined)} onPrepared={setReceipt}
        recheck={async (removeKeys, signal) => {
          const input = { ...scope, sourceConnectionId: source.connectionId, sourceIdentifier: source.document.identifier,
            targetIdentifier: preview.target.identifier, removeKeys, includeDescription: preview.includeDescription };
          return checkPreview(await dashboardUpdates.preview(input, signal), input, source, destination);
        }} />
    );
  }

  return (
    <div className="space-y-5">
      {renderSteps(1, onBack)}
      <section className="card p-5" aria-label="Choose destinations">
        <StepHeading>Choose destinations</StepHeading>
        {operationChoice}
        {source && <>
          <div className="mt-5 border-y border-border py-3 text-sm">
            <p className="break-words font-semibold text-content-primary">Source · {source.instance.label} / {source.document.name}</p>
            <p className="mt-1 break-words text-xs text-content-secondary">
              {source.document.identifier}
              {source.document.updatedAt && ` · Last changed ${new Date(source.document.updatedAt).toLocaleString()}`}
              {source.url && <a className="ml-2 inline-flex items-center gap-1 text-omni-700 underline" href={source.url} target="_blank" rel="noopener noreferrer">Open source <ExternalLink size={12} aria-hidden="true" /></a>}
            </p>
          </div>
          <div className="mt-4">
            <p className="mb-1.5 text-sm font-semibold text-content-primary">Production instance</p>
            <ComboBox options={destinations.map(row => ({ value: row.id, label: row.label, subtitle: row.baseUrl }))}
              ariaLabel="Production instance" optionLayout="stacked" allowFreeText={false} value={destinationId}
              placeholder="Choose a saved destination instance" emptyLabel="No matching destination instances" onChange={setDestinationId} />
          </div>
          {destination && <TargetPicker key={destination.id} source={source} destination={destination} onReview={setPreview} />}
        </>}
      </section>
      <button type="button" className="btn-secondary" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />Back to dashboards</button>
    </div>
  );
}

function ReviewDraft({ initial, scope, instanceLabel, renderSteps, onBack, recheck, onPrepared }: {
  initial: DashboardUpdatePreview;
  scope: UpdateScope;
  instanceLabel?: string;
  renderSteps?: RenderSteps;
  onBack: () => void;
  recheck?: (removeKeys: string[], signal: AbortSignal) => Promise<DashboardUpdatePreview>;
  onPrepared: (receipt: DashboardUpdateReceipt, confirmed?: boolean) => void;
}) {
  const request = useUpdateRequest();
  const [preview, setPreview] = useState(initial);
  const [removals, setRemovals] = useState(initial.diff.removed);
  const [approvedRemovals, setApprovedRemovals] = useState(false);
  const [approvedSql, setApprovedSql] = useState(false);
  const [stale, setStale] = useState(false);
  const { diff, target, source, restoring } = preview;
  const removable = [...diff.retained, ...diff.removed];
  const blocked = stale || diff.blockers.length > 0 || !preview.id || Boolean(request.error);
  const canPrepare = !blocked && !request.busy && !preview.unchanged && (!diff.removed.length || approvedRemovals)
    && (!diff.sqlKeys?.length || approvedSql);

  function refresh() {
    if (!recheck) return;
    setApprovedRemovals(false);
    setApprovedSql(false);
    setStale(true);
    void request.run('Checking the selected changes…', signal => recheck(removals, signal), next => {
      if (!sameDashboard(next.target, target)) throw new Error('The destination changed. Select the production dashboard again.');
      setPreview(next);
      setStale(false);
    });
  }

  function prepare() {
    if (!canPrepare) return;
    setApprovedRemovals(false);
    setApprovedSql(false);
    void request.run('Preparing and checking the production draft…', () => dashboardUpdates.prepare(preview.id, preview.diff.removed, diff.sqlKeys),
      result => onPrepared(checkReceipt(result, preview, scope)),
      message => onPrepared(uncertainReceipt(preview, scope, message), false));
  }

  if (request.expired) return request.feedback;
  return (
    <div className="space-y-5">
      {renderSteps?.(2, onBack, request.busy)}
      <section className="card space-y-4 p-5">
        <div>
          <StepHeading>{restoring ? 'Review restore' : 'Review package'}</StepHeading>
          <p className="mt-1 break-words text-sm text-content-secondary">
            {restoring ? 'Compare the current dashboard with its saved production version. Restoring requires a new draft and publication.'
              : <>Source · <a href={source.url} target="_blank" rel="noopener noreferrer" className="text-omni-700 underline">{source.name}</a> · {source.identifier}</>}
          </p>
        </div>
        <DashboardUpdateTargetCard target={target} instance={instanceLabel} />
        {!blocked && preview.unchanged && <p role="status" className="rounded-card bg-surface-secondary p-3 text-sm font-semibold text-content-primary">Already up to date. No draft is needed.</p>}
        <DashboardUpdateReview diff={diff} />
        {recheck && removable.length > 0 && (
          <details className="rounded-card border border-border p-3 text-sm text-content-secondary">
            <summary className="cursor-pointer font-semibold text-content-primary">Choose production-only tiles to remove ({removals.length} selected)</summary>
            <p className="mt-2">Production-only tiles stay in place by default. Recheck changes after editing this list.</p>
            <div className="mt-2 max-h-52 space-y-2 overflow-y-auto">
              {removable.map(key => (
                <label key={key} className="flex items-start gap-2 break-all">
                  <input type="checkbox" className="mt-1 accent-omni-600" checked={removals.includes(key)} disabled={request.busy}
                    onChange={event => {
                      setRemovals(event.target.checked ? [...removals, key] : removals.filter(value => value !== key));
                      setApprovedRemovals(false);
                      setStale(true);
                    }} />
                  Remove <DashboardUpdateTile diff={diff} tileKey={key} />
                </label>
              ))}
            </div>
          </details>
        )}
        {stale && !request.busy && <p role="status" className="text-sm font-semibold text-amber-900">This review is out of date. Recheck changes to continue.</p>}
        {!blocked && !!diff.sqlKeys?.length && (
          <label className="flex items-start gap-2 text-sm font-semibold text-content-primary">
            <input type="checkbox" className="mt-1 accent-omni-600" checked={approvedSql} disabled={request.busy}
              onChange={event => setApprovedSql(event.target.checked)} />
            I reviewed the SQL in Omni for tiles {diff.sqlKeys.join(', ')} and approve it for {target.name} on {target.connectionId}.
          </label>
        )}
        {!blocked && diff.removed.length > 0 && (
          <label className="flex items-start gap-2 text-sm font-semibold text-red-800">
            <input type="checkbox" className="mt-1 accent-omni-600" checked={approvedRemovals} disabled={request.busy}
              onChange={event => setApprovedRemovals(event.target.checked)} />
            I approve the listed removals from {target.name} ({target.identifier}).
          </label>
        )}
        {request.feedback}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <button type="button" className="btn-secondary" disabled={request.busy} onClick={onBack}>
            <ArrowLeft size={15} aria-hidden="true" />{restoring ? 'Cancel restore' : 'Back to destinations'}
          </button>
          <div className="flex flex-wrap gap-2">
            {recheck && <button type="button" className="btn-secondary" disabled={request.busy} onClick={refresh}>
              <RefreshCw size={14} aria-hidden="true" />Recheck changes
            </button>}
            {(!preview.unchanged || blocked) && (
              <button type="button" className="btn-primary" disabled={!canPrepare} onClick={prepare}>
                {restoring ? 'Prepare restore draft' : 'Prepare production draft'}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export function DashboardUpdateStatus(props: StatusProps) {
  const { id, updatedAt, status, draftIdentifier, canPublish, canRestore } = props.initial;
  return <UpdateStatus key={JSON.stringify([id, updatedAt, status, draftIdentifier, canPublish, canRestore])} {...props} />;
}

function UpdateStatus({ initial, onChange, onBack }: StatusProps) {
  const [receipt, setReceipt] = useState(initial);
  const [restore, setRestore] = useState<DashboardUpdatePreview>();
  const [exclusive, setExclusive] = useState(false);
  const [discarded, setDiscarded] = useState(false);
  const request = useUpdateRequest();
  const { id, status, target, draftIdentifier, requiresReconciliation } = receipt;
  const [tone, label] = STATUS[status];
  const publishable = status === 'draft' && receipt.canPublish && Boolean(draftIdentifier) && !request.error;
  const reviewing = status === 'draft' || status === 'unknown' || status === 'unverified';
  const terminal = status === 'verified' || status === 'closed' || status === 'conflict';

  function showResult(result: DashboardUpdateReceipt, confirmed = true) {
    setReceipt(result);
    setRestore(undefined);
    if (confirmed) onChange?.(result);
  }

  function act(action: 'verify' | 'publish' | 'close') {
    if (request.busy || terminal) return;
    if (action === 'publish' && (!publishable || !exclusive || discarded)) return;
    if (action === 'close' && (!reviewing || !discarded)) return;
    setExclusive(false);
    setDiscarded(false);
    const progress = { verify: 'Checking the original dashboard…', publish: 'Publishing and checking the dashboard…', close: 'Checking the baseline and draft…' };
    void request.run(progress[action], () => {
      if (action === 'publish' && draftIdentifier) return dashboardUpdates.publish(id, draftIdentifier);
      if (action === 'close') return dashboardUpdates.close(id, requiresReconciliation);
      return dashboardUpdates.verify(id);
    }, result => showResult(checkReceipt(result, receipt, receipt)),
    action === 'verify' ? undefined : message => setReceipt(uncertainReceipt(receipt, receipt, message)));
  }

  function reviewRestore() {
    if (status !== 'verified' || !receipt.canRestore || request.busy) return;
    void request.run('Comparing the saved version with production…', () => dashboardUpdates.restore(id), result => {
      if (!result.id || result.id === id || !result.restoring || !sameDashboard(result.target, target)) {
        throw new Error('This restore does not match the original production dashboard.');
      }
      setRestore(result);
    });
  }

  if (request.expired) return request.feedback;
  if (restore) return <ReviewDraft initial={restore} scope={receipt} onBack={() => setRestore(undefined)} onPrepared={showResult} />;

  return (
    <div className="space-y-4">
      {request.busy ? request.feedback : <div role="status" aria-live="polite" className="space-y-2 text-sm text-content-secondary">
        <StatusChip status={tone} label={label} size="md" />
        <p className="break-words">{receipt.message}</p>
        {draftIdentifier && <p className="break-all text-xs">Draft identifier · {draftIdentifier}</p>}
      </div>}
      <DashboardUpdateTargetCard target={target} linkLabel={status === 'verified' ? 'Open production dashboard' : 'Review in Omni'} />
      <div>
        <p className="mb-2 break-words text-sm font-semibold text-content-primary">
          {receipt.restoring ? 'Restore from the previous production version' : `Source · ${receipt.source.name} (${receipt.source.identifier})`}
        </p>
        <DashboardUpdateReview diff={receipt.diff} />
      </div>
      {!request.busy && request.feedback}
      {!terminal && (
        <div className="space-y-3 border-t border-border pt-4 text-sm text-content-secondary">
          {status === 'draft' && !request.error
            ? <p>{publishable
              ? 'If other editors can change the draft, review and publish it in Omni. Then return here to verify the result.'
              : 'Review and publish the draft in Omni. Then return here to verify the result.'}</p>
            : <p>Check the original production dashboard before taking further action. Verification does not repeat a write.</p>}
          {publishable && (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1 accent-omni-600" checked={exclusive} disabled={request.busy || discarded}
                onChange={event => setExclusive(event.target.checked)} />
              <span>I reviewed draft <strong className="break-all">{draftIdentifier}</strong> for <strong className="break-all">{target.name} ({target.identifier})</strong> and have exclusive editing access through publication. OmniKit cannot lock out other editors.</span>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            {publishable && <button type="button" className="btn-primary" disabled={!exclusive || request.busy || discarded}
              onClick={() => act('publish')}>Publish to existing dashboard</button>}
            <button type="button" className="btn-secondary" disabled={request.busy} onClick={() => act('verify')}>
              {requiresReconciliation ? 'Check recorded content' : 'Verify publication'}
            </button>
          </div>
          {reviewing && (
            <details>
              <summary className="cursor-pointer font-semibold text-content-primary">
                {requiresReconciliation ? 'Reconcile an older review' : 'Discarded the draft in Omni?'}
              </summary>
              <label className="my-3 flex items-start gap-2">
                <input type="checkbox" className="mt-1 accent-omni-600" checked={discarded} disabled={request.busy}
                  onChange={event => { setDiscarded(event.target.checked); setExclusive(false); }} />
                {requiresReconciliation
                  ? 'I checked the live content, theme and inherited access in Omni and confirmed no main draft remains. Closing releases the reservation without publishing.'
                  : 'I confirmed that production is unchanged and no draft remains in Omni. Closing this review will only release the reservation.'}
              </label>
              <button type="button" className="btn-secondary" disabled={!discarded || request.busy} onClick={() => act('close')}>
                {requiresReconciliation ? 'Close older review' : 'Close review after discarding in Omni'}
              </button>
            </details>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <Link className="text-sm font-semibold text-omni-700 underline" to={`/history?dashboardUpdate=${encodeURIComponent(id)}`}>View deployment record</Link>
        {status === 'verified' && receipt.canRestore && <button type="button" className="btn-secondary btn-sm" disabled={request.busy} onClick={reviewRestore}>Review restore</button>}
        {onBack && <button type="button" className="btn-secondary btn-sm" disabled={request.busy} onClick={onBack}>Back to dashboards</button>}
      </div>
    </div>
  );
}
