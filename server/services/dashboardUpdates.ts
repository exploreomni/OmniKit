import type { DashboardUpdateInput, DashboardUpdateReceipt } from '../../shared/dashboardUpdate';
import { dashboardUpdateMode } from './dashboardMigrationFeatureFlags';
import { dashboardThemeFingerprint } from './dashboardPackageTransport';
import { bindDraftPatch, dashboardUpdateFingerprint, dashboardUpdateIntermediates } from './dashboardUpdateDiff';
import {
  credentials, draftBindings, identifier, listUpdateTargets, parseUpdateInput, publishedIdentity, readPublished, reviewUpdate, savedInstance,
} from './dashboardUpdateEvidence';
import {
  DashboardUpdateError, entries, findUpdate, publicReceipt, saveUpdate, snapshotContent,
  type DashboardUpdateApproval, type DashboardUpdateEntry,
} from './dashboardUpdateStore';
import { packageHash } from './dashboardPackagePlan';
import { readUpdateSchema } from './dashboardUpdateSchema';
import { listJobs } from './jobStore';
import { hasUnresolvedMigrationDestinationModelMutation, reserveMigrationDestinationModels } from './migrationScopeReservation';
import { listInstances, VAULT_SESSION_ABORT_SIGNAL } from './nativeVault';
import { OmniClient, OmniClientError, type OmniWriteDispatchGuard } from './omniClient';

type Review = Awaited<ReturnType<typeof reviewUpdate>>;
type Approval = { approval: DashboardUpdateApproval; session: AbortSignal; expires: number; sqlKeys: string[] };
const approvals = new Map<string, Approval>();
const active = new Set<string>();

function requireUpdate(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DashboardUpdateError(message);
}

async function preview(input: DashboardUpdateInput, restore?: DashboardUpdateEntry, signal?: AbortSignal) {
  const { preview, approval, patches, session, target } = await reviewUpdate(input, restore, signal);
  if (!preview.diff.blockers.length && await mainDraft(target.client, preview.target.identifier)) {
    preview.diff.blockers.push('This dashboard already has a main draft. Resolve it in Omni and review again.');
    preview.unchanged = false;
  }
  session.throwIfAborted();
  if (!preview.unchanged && !preview.diff.blockers.length && patches.length) {
    for (const [id, row] of approvals) if (row.session.aborted || row.expires <= Date.now()) approvals.delete(id);
    if (approvals.size >= 100) approvals.delete(approvals.keys().next().value!);
    approvals.set(preview.id, { approval, session, expires: Date.now() + 15 * 60_000, sqlKeys: preview.diff.sqlKeys ?? [] });
  }
  return preview;
}

function requiredEntry(id: string) {
  const row = findUpdate(id);
  requireUpdate(row, 'No saved update was found. Review the existing dashboard before starting another update.');
  return row;
}

async function recheck(approval: DashboardUpdateApproval, signal?: AbortSignal) {
  requireUpdate(approval.version === 2, 'This older review cannot authorize a write. Reconcile it in History and start a new review.');
  const restore = approval.restoreFrom ? requiredEntry(approval.restoreFrom) : undefined;
  const review = await reviewUpdate(approval.input, restore, signal);
  requireUpdate(!review.preview.diff.blockers.length && !review.preview.unchanged && review.patches.length
    && packageHash(approval) === packageHash(review.approval),
  'The source, destination, model, access or approved changes have changed. Review them again.');
  return review;
}

function finish(entry: DashboardUpdateEntry, status: DashboardUpdateReceipt['status'], message: string) {
  entry.receipt.status = status;
  entry.receipt.message = message;
  return saveUpdate(entry);
}

function reserve(entry: DashboardUpdateEntry) {
  const { target, id } = entry.receipt;
  const scopes = listInstances().filter(row => new URL(row.baseUrl).origin === new URL(target.url).origin)
    .map(row => ({ destinationInstanceId: row.id, targetModelId: target.modelId! }));
  requireUpdate(!hasUnresolvedMigrationDestinationModelMutation(listJobs(Number.MAX_SAFE_INTEGER), scopes),
    'Another deployment has an unresolved change to this model. Reconcile it in History first.');
  return reserveMigrationDestinationModels('update:' + id, scopes);
}

// Persist intent at the client's last synchronous boundary, after the request
// queue and outbound destination checks. Never authorize a second dispatch.
function guard(entry: DashboardUpdateEntry, review: Review, operation: NonNullable<DashboardUpdateEntry['dispatch']>,
  signal?: AbortSignal, patchIndex?: number): OmniWriteDispatchGuard {
  let used = false;
  return { signal, assertCanDispatch() {
    review.session.throwIfAborted();
    const mode = dashboardUpdateMode();
    const current = requiredEntry(entry.receipt.id);
    requireUpdate(!used && mode !== 'off' && (operation !== 'publish' || mode === 'publish' && !current.publishAttempted)
      && active.has(entry.receipt.id) && current.receipt.status === entry.receipt.status
      && current.approval.credentials === credentials(entry.approval.input, !!entry.approval.restoreFrom),
    'The authority to update this dashboard changed. Review again.');
    used = true;
    entry.dispatch = operation;
    entry.patchIndex = patchIndex;
    if (operation === 'publish') {
      entry.publishAttempted = true;
      entry.receipt.status = 'publishing';
    }
    saveUpdate(entry);
  } };
}

async function mainDraft(client: OmniClient, slug: string) {
  const rows = await client.listDocumentDrafts(slug);
  const branch = (value: unknown) => value === null
    || (!!value && typeof value === 'object' && 'id' in value && identifier(value.id));
  requireUpdate(rows.every(row => row.publishedIdentifier === slug && identifier(row.identifier)
    && row.status === 'active' && branch(row.branch) && (!Object.hasOwn(row, 'orgBranch') || branch(row.orgBranch))),
  'The draft list cannot be tied to the selected dashboard.');
  const main = rows.filter(row => row.branch === null && row.orgBranch == null);
  requireUpdate(main.length <= 1, 'Multiple main drafts were returned. Review the dashboard in Omni.');
  return main[0];
}

async function checkDraft(entry: DashboardUpdateEntry, client: OmniClient, expected: string) {
  const { draftIdentifier, target } = entry.receipt;
  requireUpdate(draftIdentifier, 'The prepared draft identifier is missing.');
  const draft = await client.getDocumentDraftStateV2(target.identifier, draftIdentifier);
  const parent = draft.draftOf as { identifier?: unknown } | undefined;
  requireUpdate((parent == null || parent.identifier === target.identifier) && draft.modelId === target.modelId && !draft.branchId
    && (!draft.identifier || draft.identifier === draftIdentifier)
    && identifier(draft.workbookModelId) && draft.workbookModelId !== entry.approval.targetWorkbookId
    && (!entry.draftModelId || draft.workbookModelId === entry.draftModelId),
  'The named draft no longer matches the reviewed dashboard.');
  const queries = await draftBindings(client, draft, target.connectionId, entry.approval);
  requireUpdate(dashboardUpdateFingerprint(draft, queries) === expected, 'The named draft content differs from the review.');
  // Named V2 reads can omit draftOf. The current main draft list must
  // independently corroborate the parent, version, currency and identifier.
  const main = await mainDraft(client, target.identifier);
  requireUpdate(main && main.identifier === draftIdentifier && main.workbookModelId === draft.workbookModelId
    && main.draftOutOfDate === false, 'The named draft is no longer the current main draft.');
  entry.draftModelId = draft.workbookModelId;
  return packageHash([draftIdentifier, draft.workbookModelId, target.identifier, expected, queries]);
}

async function checkBaseline(entry: DashboardUpdateEntry, review: Review) {
  const { target } = entry.receipt;
  const { client } = review.target;
  const [live, exported] = await Promise.all([client.getDocumentStateV2(target.identifier), client.exportDocument(target.identifier)]);
  requireUpdate(publishedIdentity(target.identifier, live, exported) === target.stableDocumentId
    && dashboardThemeFingerprint(exported) === review.target.themeHash
    && live.workbookModelId === entry.approval.targetWorkbookId
    && dashboardUpdateFingerprint(live, entry.approval.targetQueries) === entry.approval.targetHash,
  'Production changed during draft preparation.');
}

async function prepare(id: string, removals: unknown, approvedSqlKeys: unknown, signal?: AbortSignal) {
  const existing = findUpdate(id);
  if (existing) return publicReceipt(existing);
  const saved = approvals.get(id);
  approvals.delete(id);
  requireUpdate(saved && !saved.session.aborted && saved.expires > Date.now(), 'The preview expired. Review the dashboard again.');
  requireUpdate(Array.isArray(removals) && removals.length <= 500 && removals.every(identifier)
    && packageHash([...removals].sort()) === packageHash([...saved.approval.input.removeKeys].sort()),
  'Confirm exactly the production-only tiles listed for removal.');
  const sqlKeys = approvedSqlKeys === undefined ? [] : approvedSqlKeys;
  requireUpdate(Array.isArray(sqlKeys) && sqlKeys.length === saved.sqlKeys.length && sqlKeys.every(identifier)
    && packageHash([...sqlKeys].sort()) === packageHash([...saved.sqlKeys].sort()),
  'Review the saved SQL in Omni and approve exactly the SQL tiles listed in the preview.');
  const review = await recheck(saved.approval, signal);
  saved.session.throwIfAborted();
  const { target, approval, patches } = review;
  const entry: DashboardUpdateEntry = {
    approval, createdAt: Date.now(), snapshot: snapshotContent(target.state),
    receipt: { ...review.preview, id, status: 'preparing', message: 'Preparing the approved draft.', updatedAt: Date.now(),
      sourceInstanceId: approval.input.sourceInstanceId, targetInstanceId: approval.input.targetInstanceId,
      canRestore: false, canPublish: false },
  };
  const expected = dashboardUpdateIntermediates(target.state, patches, target.queries);
  const release = reserve(entry);
  try {
    await checkBaseline(entry, review);
    review.session.throwIfAborted();
    requireUpdate(saved.expires > Date.now(), 'The preview expired. Review again.');
    saveUpdate(entry);
    const parent = entry.receipt.target.identifier;
    const client = target.client;
    try {
      if (await mainDraft(client, parent)) {
        return finish(entry, 'conflict', 'This dashboard already has a draft. Resolve it in Omni before preparing another.');
      }
      for (let index = 0; index < patches.length; index++) {
        if (!index) {
          const result = await client.createDocumentDraft(parent, patches[0], guard(entry, review, 'create', signal, 0));
          review.session.throwIfAborted();
          requireUpdate(identifier(result.draftIdentifier) && result.draftIdentifier !== parent
            && parent === result.identifier, 'The returned draft identity is unexpected.');
          entry.receipt.draftIdentifier = result.draftIdentifier;
          saveUpdate(entry);
        } else {
          requireUpdate(entry.draftModelId, 'The draft workbook could not be verified.');
          const patch = bindDraftPatch(patches[index], approval.targetWorkbookId, entry.draftModelId);
          await client.patchDocumentDraft(parent, entry.receipt.draftIdentifier!, patch, guard(entry, review, 'patch', signal, index));
        }
        const final = index === patches.length - 1;
        const hash = await checkDraft(entry, client, final ? approval.expectedHash : expected[index]);
        if (final) entry.draftHash = hash;
        await checkBaseline(entry, review);
        review.session.throwIfAborted();
        saveUpdate(entry);
      }
      return finish(entry, 'draft', 'Draft verified. The published dashboard is unchanged.');
    } catch (error) {
      review.session.throwIfAborted();
      if (!entry.dispatch || (entry.dispatch === 'create' && !entry.receipt.draftIdentifier
        && error instanceof OmniClientError && [400, 401, 403, 404, 409, 422].includes(error.status))) {
        return finish(entry, 'conflict', error instanceof OmniClientError && error.status === 409
          ? 'This dashboard already has a draft. Resolve it in Omni before preparing another.'
          : 'Draft creation was stopped. Check editing permissions and review the dashboard again.');
      }
      return finish(entry, 'unknown', 'Draft preparation could not be verified. Check the draft in Omni and verify here. No publish request was sent.');
    }
  } finally { release(); }
}

async function verify(entry: DashboardUpdateEntry, signal?: AbortSignal, closing = false) {
  const { approval, receipt } = entry;
  if (['verified', 'closed', 'conflict'].includes(receipt.status)) return publicReceipt(entry);
  const instance = savedInstance(receipt.targetInstanceId, 'destination');
  const session = instance[VAULT_SESSION_ABORT_SIGNAL]!;
  requireUpdate(new URL(instance.baseUrl).origin === new URL(receipt.target.url).origin, 'The saved destination host changed.');
  const live = await readPublished(instance, receipt.target.identifier, true, signal);
  const schema = approval.sharedSchemaHash ? await readUpdateSchema(live) : undefined;
  session.throwIfAborted();
  if (!receipt.target.stableDocumentId || live.identity.stableDocumentId !== receipt.target.stableDocumentId
    || schema?.hash !== approval.sharedSchemaHash
    || !live.matchesProtection(approval) || entry.publicationMismatch) {
    return finish(entry, 'unverified', 'Production identity, access, theme, model or publication evidence differs. Inspect the original dashboard in Omni.');
  }
  if (approval.version === 1) {
    const original = live.hash === approval.targetHash && live.state.workbookModelId === approval.targetWorkbookId;
    const published = live.hash === approval.expectedHash && !!entry.draftModelId && live.state.workbookModelId === entry.draftModelId;
    if (!original && !published) {
      return finish(entry, 'unverified', 'The live content or workbook differs from both recorded versions. Review intervening edits in Omni.');
    }
    if (!closing) {
      return finish(entry, 'unverified', 'The recorded content matches. Check the theme and inherited access in Omni and resolve any outstanding draft before closing this older review.');
    }
    requireUpdate(!await mainDraft(live.client, receipt.target.identifier), 'A main draft still exists. Resolve it in Omni first.');
    session.throwIfAborted();
    return finish(entry, 'closed', 'Older review closed after operator checks. Start a new review before publishing any further changes.');
  }
  if (live.hash === approval.expectedHash) {
    if (!entry.draftModelId || live.state.workbookModelId !== entry.draftModelId) {
      return finish(entry, 'unverified', 'The content matches but the published workbook is not the verified draft version.');
    }
    return finish(entry, 'verified', 'Published content, production ID, model, access, theme and dashboard path verified. Check the embed in the original application.');
  }
  if (live.hash !== approval.targetHash || live.state.workbookModelId !== approval.targetWorkbookId) {
    return finish(entry, 'unverified', 'Live content differs from both reviewed versions. Review intervening edits in Omni.');
  }
  if (closing) {
    requireUpdate(!await mainDraft(live.client, receipt.target.identifier), 'A main draft still exists. Review it in Omni first.');
    session.throwIfAborted();
    return finish(entry, 'closed', 'Original production content verified. The operator confirmed no outstanding draft.');
  }
  if (!entry.publishAttempted && receipt.draftIdentifier) {
    try {
      const hash = await checkDraft(entry, live.client, approval.expectedHash);
      session.throwIfAborted();
      if (!entry.draftHash || entry.draftHash === hash) {
        entry.draftHash = hash;
        return finish(entry, 'draft', 'Draft verified. The published dashboard is unchanged.');
      }
    } catch { session.throwIfAborted(); }
  }
  return finish(entry, 'unknown', 'Production still matches the original. Check the pending operation and draft in Omni. No write was retried.');
}

async function publish(entry: DashboardUpdateEntry, draft: unknown, signal?: AbortSignal) {
  if (entry.publishAttempted || entry.receipt.status === 'verified') return publicReceipt(entry);
  requireUpdate(entry.receipt.target.stableDocumentId && dashboardUpdateMode() === 'publish' && entry.receipt.status === 'draft' && entry.draftHash
    && draft === entry.receipt.draftIdentifier, 'Review and publish the prepared draft in Omni, then verify here.');
  const release = reserve(entry);
  try {
    const review = await recheck(entry.approval, signal);
    const client = review.target.client;
    try {
      // This endpoint consumes the current main draft. Do not publish without
      // the explicit exclusive-editing confirmation and a fresh named read.
      await checkBaseline(entry, review);
      requireUpdate(await checkDraft(entry, client, entry.approval.expectedHash) === entry.draftHash, 'Draft changed.');
      const result = await client.publishDashboardUpdate(entry.receipt.target.identifier, guard(entry, review, 'publish', signal));
      review.session.throwIfAborted();
      if (result.identifier && result.identifier !== entry.receipt.target.identifier) {
        entry.publicationMismatch = true;
        return finish(entry, 'unverified', 'Omni returned another identifier. Inspect production before continuing.');
      }
      finish(entry, 'unverified', 'Omni reported publication. Verify the original dashboard before continuing.');
    } catch (error) {
      review.session.throwIfAborted();
      if (!entry.publishAttempted) return finish(entry, 'unknown', 'Draft verification failed. Publication stopped. Review the draft in Omni.');
      if (error instanceof OmniClientError && [401, 403].includes(error.status)) {
        return finish(entry, 'unknown', 'Omni denied publication. Check the credential and editing permissions, then review the draft in Omni.');
      }
      finish(entry, 'unknown', 'Publication could not be confirmed. Verify the existing dashboard before continuing.');
    }
    try { return await verify(entry, signal); }
    catch { return publicReceipt(entry); }
  } finally { release(); }
}

export async function dashboardUpdateAction(action: string, body: unknown, signal?: AbortSignal) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DashboardUpdateError('Invalid dashboard request.', 400);
  const raw = body as Record<string, unknown>;
  const allowed: Record<string, string[]> = {
    targets: ['instanceId'], preview: ['sourceInstanceId', 'sourceConnectionId', 'sourceIdentifier', 'targetInstanceId', 'targetIdentifier', 'removeKeys'],
    history: [], prepare: ['id', 'confirmDraft', 'approvedRemovals'], publish: ['id', 'draftIdentifier', 'confirmExclusiveEditing'],
    verify: ['id'], restore: ['id'], close: ['id', 'confirmNoDraft'],
  };
  if (action === 'preview' && Object.hasOwn(raw, 'includeDescription')) allowed.preview.push('includeDescription');
  if (action === 'prepare' && Object.hasOwn(raw, 'approvedSqlKeys')) allowed.prepare.push('approvedSqlKeys');
  if (action === 'close' && Object.hasOwn(raw, 'confirmLegacyReview')) allowed.close.push('confirmLegacyReview');
  if (!Object.hasOwn(allowed, action) || Object.keys(raw).length !== allowed[action].length
    || !allowed[action].every(key => Object.hasOwn(raw, key))) {
    throw new DashboardUpdateError('Invalid dashboard update operation.', 400);
  }
  if (action === 'history') return entries().map(publicReceipt);
  if (dashboardUpdateMode() === 'off' && !['verify', 'close'].includes(action)) throw new DashboardUpdateError('Dashboard updates are disabled.', 404);
  if (action === 'targets' && identifier(raw.instanceId)) return listUpdateTargets(raw.instanceId, signal);
  if (action === 'preview') return preview(parseUpdateInput(raw), undefined, signal);
  const id = raw.id;
  requireUpdate(identifier(id) && !active.has(id), 'An operation is already running or the review is invalid. Check History.');
  active.add(id);
  try {
    if (action === 'prepare' && raw.confirmDraft === true) return await prepare(id, raw.approvedRemovals, raw.approvedSqlKeys, signal);
    const entry = requiredEntry(id);
    if (action === 'publish' && raw.confirmExclusiveEditing === true) return await publish(entry, raw.draftIdentifier, signal);
    if (action === 'verify') return await verify(entry, signal);
    if (action === 'close' && raw.confirmNoDraft === true) {
      requireUpdate(entry.approval.version !== 1 || raw.confirmLegacyReview === true,
        'Confirm the production content, theme and inherited access in Omni before closing this older review.');
      return await verify(entry, signal, true);
    }
    if (action === 'restore' && publicReceipt(entry).canRestore) {
      return await preview({ ...entry.approval.input, removeKeys: entry.receipt.diff.added }, entry, signal);
    }
    throw new DashboardUpdateError('The requested confirmation or release is unavailable.', 400);
  } finally { active.delete(id); }
}
