import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { apiMiddleware } from '../server/apiMiddleware';
import { packageHash } from '../server/services/dashboardPackagePlan';
import { dashboardThemeFingerprint } from '../server/services/dashboardPackageTransport';
import { closeJobStoreForTests } from '../server/services/jobStore';
import { getVaultPath, lockVault, readDashboardUpdates, saveDashboardUpdates, unlockVault, upsertInstance } from '../server/services/nativeVault';
import { OmniClient, OmniClientError, type OmniWriteDispatchGuard } from '../server/services/omniClient';

const keys = ['OMNIKIT_VAULT_PATH', 'OMNIKIT_JOB_HISTORY_PATH', 'OMNIKIT_JOBS_PATH', 'OMNIKIT_DASHBOARD_UPDATES'];
const password = 'fictional update integration passphrase';
const uuid = '9e289981-1061-445f-8533-20e5088b1889';
const sourceStable = 'b56e1f78-eec9-40d0-9c3a-52ddf8d56872';
const route = '/api/v2/documents/customer-facing/draft';
let draftRevision = 0;
let draftParent: string, stable: string | undefined, outdated: boolean;
let draftBranch: unknown, targetHasApp: boolean | undefined;
type Files = Record<string, string>;
const extraFile = 'example.warehouse/stock.view';
const columnView = [
  'catalog: example', 'schema: warehouse', 'table_name: stock',
  'dimensions:', '  item_id:', '    sql: \'"ITEM_ID"\'', '    primary_key: true', '    format: ID',
  'measures:', '  count:', '    aggregate_type: count',
].join('\n');
let shared: { dev: Files; prod: Files; authoredDev: Files; authoredProd: Files; oldVersion?: boolean } | undefined;
let ownerSource: 'folder' | 'direct' | undefined;
let grantingFolder: string | undefined;
const theme = (id: string, color = 'blue') => ({
  customThemeId: id, customTheme: { id, name: 'Dashboard theme', styles: { color } },
});
let targetTheme: ReturnType<typeof theme> | null;
const input = { sourceInstanceId: 'dev', sourceIdentifier: 'development', sourceConnectionId: 'dev-connection',
  targetInstanceId: 'prod', targetIdentifier: 'https://prod.example.invalid/dashboards/customer-facing', removeKeys: [] };
const dashboard = (side: string, chart: string) => ({
  name: side + ' title', modelId: side + '-model', workbookModelId: side + '-local',
  queryPresentations: { data: { '1': { name: 'Quantity', type: 'query', query: { fields: ['orders.count'] }, visConfig: { type: chart } } }, order: ['1'] },
  controls: { data: {}, order: [] }, settings: {}, containers: [{ type: 'grid', queryPresentationKeys: ['1'] }],
});
type State = ReturnType<typeof dashboard>;
let old: Array<string | undefined>, directory: string, dev: State, prod: State, draft: State | undefined;
let metadata: string, reportedSlug: string, changeIdentity: boolean, lost: boolean, failDraft: boolean, calls: string[], access: string;

async function request(action: string, data: object, expect = 200, origin = 'http://127.0.0.1:5174') {
  const req = Readable.from([Buffer.from(JSON.stringify(data))]) as IncomingMessage;
  req.method = 'POST';
  req.url = '/api/migration-jobs/dashboard-updates/' + action;
  req.headers = { host: '127.0.0.1:5174', origin, 'content-type': 'application/json' };
  const chunks: Buffer[] = [];
  const res = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } }) as unknown as ServerResponse;
  res.statusCode = 200;
  res.setHeader = (() => res) as ServerResponse['setHeader'];
  const done = once(res, 'finish');
  await apiMiddleware()(req, res);
  await done;
  const value = JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(res.statusCode, expect, JSON.stringify(value).slice(0, 350));
  return value;
}

beforeEach(() => {
  old = keys.map(key => process.env[key]);
  directory = mkdtempSync(join(tmpdir(), 'dashboard-update-'));
  keys.slice(0, 3).forEach((key, i) => { process.env[key] = join(directory, 'private-' + i); });
  process.env.OMNIKIT_DASHBOARD_UPDATES = 'publish';
  closeJobStoreForTests();
  unlockVault(password);
  for (const side of ['dev', 'prod']) {
    upsertInstance({ id: side, label: side, baseUrl: 'https://' + side + '.example.invalid', apiKey: 'fictional-' + side, role: 'both' });
  }
  draftRevision = 0;
  draftParent = 'customer-facing';
  draftBranch = null;
  targetHasApp = false;
  shared = undefined;
  ownerSource = undefined;
  grantingFolder = undefined;
  targetTheme = null;
  stable = uuid;
  outdated = false;
  access = 'VIEWER';
  metadata = 'original';
  reportedSlug = 'customer-facing';
  dev = dashboard('dev', 'line');
  prod = dashboard('prod', 'table');
  draft = undefined;
  lost = failDraft = changeIdentity = false;
  calls = [];
  mock.method(globalThis, 'fetch', async () => { throw new Error('Synthetic test attempted a network call'); });
  const proto = OmniClient.prototype;
  mock.method(proto, 'listCursorRecordsWithTelemetry', async () => ({
    pagination: { complete: true, returnedRecords: 2 },
    records: ['dev', 'prod'].map(side => ({ identifier: side === 'dev' ? 'development' : 'customer-facing',
      name: side + ' title', owner: { id: metadata }, scope: 'restricted', hasDashboard: true,
      hasApp: side === 'prod' ? targetHasApp : false,
      url: 'https://' + side + '.example.invalid/dashboards/' + (side === 'prod' ? reportedSlug : 'development'),
      connectionId: side + '-connection', folderPath: '/Reports' })),
  }));
  mock.method(proto, 'listModels', async ({ modelId, modelKind }: { modelId: string; modelKind: string }) => {
    const side = modelId.split('-')[0];
    return [{ id: modelId, kind: modelKind, connectionId: side + '-connection', baseModelId: side + '-model' }];
  });
  mock.method(proto, 'getModelYaml', async (id: string, options: { mode: string; branchId?: string }) => {
    if (!shared || !['dev-model', 'prod-model'].includes(id)) return { raw: { files: {} }, files: {} };
    assert.equal(options.branchId, undefined);
    const extension = options.mode === 'extension';
    const files = id === 'dev-model' ? (extension ? shared.authoredDev : shared.dev)
      : extension ? shared.authoredProd : shared.prod;
    const checksums = Object.fromEntries(Object.keys(files).map(key => [key, 'checksum']));
    const viewNames = Object.fromEntries(Object.keys(files).map(key => [key, key === extraFile ? 'example_warehouse__stock' : '']));
    const version = shared.oldVersion && extension ? 1 : 2;
    return { raw: { files, checksums, viewNames, version }, files, checksums };
  });
  mock.method(proto, 'listDocumentAccessInventory', async () => ({
    pagination: { complete: true }, principals: ownerSource
      ? [{ id: 'owner', type: 'user', role: 'OWNER', isOwner: true, accessSource: ownerSource, accessBoost: false,
        folderInfo: grantingFolder ? { id: grantingFolder } : undefined }]
      : [{ id: 'group', type: 'userGroup', role: access, accessSource: 'folder' }],
  }));
  mock.method(proto, 'listConnections', async () => ['dev', 'prod'].map(side => ({ id: side + '-connection', dialect: 'snowflake' })));
  mock.method(proto, 'exportDocument', async (slug: string) => {
    const side = slug === 'development' ? 'dev' : 'prod';
    const version = side === 'dev' ? dev.workbookModelId : prod.workbookModelId;
    return { exportVersion: '0.1', document: { name: side + ' title', identifier: slug,
      stableDocumentId: side === 'dev' ? sourceStable : stable, workbookId: version, documentId: changeIdentity ? 'another' : version },
      workbookModel: { id: version, baseModelId: side + '-model', connectionId: side + '-connection' }, queryModels: {},
      dashboard: { dashboardCustomTheme: side === 'dev' ? theme('source-theme') : targetTheme,
        queryPresentationCollection: { queryPresentationCollectionMemberships: [
        { queryPresentation: { miniUuid: 'example', query: { queryJson: { fields: ['orders.count'] } } } },
      ] } } };
  });
  // Retain the actual V2 adapter and assert its exact URL, HTTP method and write guard.
  mock.method(proto, 'request', async function (this: { instance: { label: string } }, method: string, path: string,
    options: { writeGuard?: OmniWriteDispatchGuard; body?: { queryPresentations: State['queryPresentations'] } }) {
    if (method === 'GET') {
      if (path === '/api/v2/documents/development') return Response.json(dev);
      if (path === '/api/v2/documents/customer-facing') return Response.json(prod);
      if (path === '/api/v1/documents/customer-facing/drafts') return Response.json(draft ? [{
        identifier: 'pending', publishedIdentifier: draftParent, status: 'active', draftOutOfDate: outdated,
        workbookModelId: draft.workbookModelId, branch: draftBranch, orgBranch: null,
      }] : []);
      if (path === route + '/pending') {
        if (!draft) throw new OmniClientError(404, path, 'Missing');
        return Response.json(draft);
      }
      assert.fail('Unexpected read ' + path);
    }
    assert.equal(this.instance.label, 'prod');
    assert.ok(options.writeGuard);
    options.writeGuard.assertCanDispatch();
    calls.push(method + ' ' + path);
    if (path === route && method === 'PATCH') {
      if (draft) throw new OmniClientError(409, path, 'Exists');
      assert.deepEqual(Object.keys(options.body!), ['queryPresentations']);
      draft = structuredClone(prod);
      draft.workbookModelId = 'prod-version-' + ++draftRevision;
      Object.assign(draft.queryPresentations.data, options.body!.queryPresentations.data);
      if (failDraft) throw new Error('Disconnected');
      return Response.json({ identifier: 'customer-facing', draftIdentifier: 'pending' });
    }
    assert.equal(path, route + '/publish');
    assert.equal(method, 'POST');
    assert.ok(draft);
    prod = draft;
    draft = undefined;
    if (lost) throw new Error('Disconnected');
    return Response.json({ identifier: 'customer-facing' });
  });
});

afterEach(() => {
  mock.restoreAll();
  closeJobStoreForTests();
  lockVault();
  keys.forEach((key, i) => { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i]; });
  rmSync(directory, { recursive: true, force: true });
});

const stage = (id: string, status = 200) => request('prepare', { id, confirmDraft: true, approvedRemovals: [] }, status);
const publish = (id: string, status = 200) => request('publish', { id, draftIdentifier: 'pending', confirmExclusiveEditing: true }, status);

function generatedViewPair() {
  const common = { model: 'label: Example', relationships: '[]', 'orders.topic': 'base_view: orders' };
  return { dev: { ...common }, prod: { ...common, [extraFile]: columnView },
    authoredDev: { ...common }, authoredProd: { ...common } };
}

test('an inherited owner and unused generated view survive a verified release, while access drift blocks preparation', async () => {
  shared = generatedViewPair();
  ownerSource = 'folder';
  const first = await request('preview', input);
  assert.deepEqual(first.diff.blockers, []);
  ownerSource = 'direct';
  await stage(first.id, 409);
  assert.deepEqual(calls, []);
  ownerSource = 'folder';
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).status, 'draft');
  assert.equal((await publish(id)).status, 'verified');
});

test('a changed or missing inherited grant folder blocks preparation, publication and verification', async () => {
  ownerSource = 'folder';
  grantingFolder = 'folder-one';
  const initial = await request('preview', input);
  grantingFolder = 'folder-two';
  await stage(initial.id, 409);
  assert.deepEqual(calls, []);
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).status, 'draft');
  grantingFolder = undefined;
  await publish(id, 409);
  prod = draft!;
  draft = undefined;
  assert.equal((await request('verify', { id })).status, 'unverified');
  grantingFolder = 'folder-two';
  assert.equal((await request('verify', { id })).status, 'verified');
  assert.deepEqual(calls, ['PATCH ' + route]);
});

test('extension evidence is rechecked even when the combined model has not changed', async () => {
  shared = generatedViewPair();
  const { id } = await request('preview', input);
  shared.authoredProd.model = 'label: Changed';
  await stage(id, 409);
  assert.deepEqual(calls, []);
  shared = generatedViewPair();
  const next = await request('preview', input);
  assert.equal((await stage(next.id)).status, 'draft');
  shared.authoredProd.model = 'label: Changed';
  await publish(next.id, 409);
  assert.equal((await request('verify', { id: next.id })).status, 'unverified');
  assert.deepEqual(calls, ['PATCH ' + route]);
});

test('extra views cannot conceal overlays, grants, computed fields, incomplete snapshots or dependencies', async () => {
  const changes: Array<(models: NonNullable<typeof shared>) => void> = [
    m => { m.authoredProd[extraFile] = columnView; },
    m => { m.authoredProd = { model: '{}' }; },
    m => { m.authoredProd.model = 'label: Different'; },
    m => { m.oldVersion = true; },
    m => { m.prod[extraFile] += '\nrequired_access_grants: [internal]'; },
    m => { m.prod[extraFile] = columnView.replace('"ITEM_ID"', '1 + 2'); },
    m => { m.prod[extraFile] = columnView.replace('table_name: stock', 'table_name: another'); },
    m => { m.prod[extraFile] = columnView.replace('aggregate_type: count', 'aggregate_type: sum'); },
    m => { m.dev.relationships = m.prod.relationships = '- join_from_view: example_warehouse__stock'; },
    m => { m.dev.model = m.prod.model = 'sql: SELECT * FROM warehouse.stock'; },
  ];
  for (const change of changes) {
    shared = generatedViewPair();
    change(shared);
    const preview = await request('preview', input);
    assert.match(preview.diff.blockers.join(' '), /Extra destination views/);
    await stage(preview.id, 409);
  }
  shared = generatedViewPair();
  dev.queryPresentations.data['1'].query.fields = ['example_warehouse__stock.item_id'];
  assert.match((await request('preview', input)).diff.blockers.join(' '), /Extra destination views/);
  assert.deepEqual(calls, []);
});

test('two releases, unchanged repeat and a reviewed restore keep the original dashboard URL, UUID and model', async () => {
  let last = '';
  for (const chart of ['line', 'bar']) {
    dev = dashboard('dev', chart);
    const before = structuredClone(prod);
    const preview = await request('preview', input);
    assert.deepEqual(preview.diff.blockers, []);
    assert.equal(preview.target.url, input.targetIdentifier);
    assert.equal(preview.target.stableDocumentId, uuid);
    assert.deepEqual(preview.diff.tiles[0].changes, ['Visualization']);
    last = preview.id;
    assert.equal((await stage(last)).status, 'draft');
    assert.deepEqual(prod, before);
    assert.equal((await stage(last)).status, 'draft');
    assert.equal((await publish(last)).status, 'verified');
    assert.equal((await publish(last)).status, 'verified');
    assert.deepEqual(prod, { ...dashboard('prod', chart), workbookModelId: 'prod-version-' + draftRevision });
    assert.equal((await request('preview', input)).unchanged, true);
  }
  assert.equal(calls.length, 4);
  lockVault();
  await request('history', {}, 423);
  unlockVault(password);
  const history = await request('history', {});
  assert.equal(history.length, 2);
  assert.ok(!JSON.stringify(history).includes('orders.count'));
  assert.ok(!readFileSync(getVaultPath()).includes('customer-facing'));
  const restore = await request('restore', { id: last });
  assert.equal(restore.restoring, true);
  assert.equal((await stage(restore.id)).status, 'draft');
  assert.equal((await publish(restore.id)).status, 'verified');
  assert.deepEqual(prod, { ...dashboard('prod', 'line'), workbookModelId: 'prod-version-3' });
  assert.deepEqual(calls, Array(3).fill(['PATCH ' + route, 'POST ' + route + '/publish']).flat());
});

test('wrong host, signed URL, self-target, tampered input, stale approval and a remapped identifier never write', async () => {
  await request('preview', input, 403, 'https://unrelated.example');
  await request('preview', { ...input, targetIdentifier: 'https://dev.example.invalid/dashboards/development' }, 400);
  await request('preview', { ...input, targetIdentifier: input.targetIdentifier + '?signature=secret' }, 400);
  await request('preview', { ...input, targetIdentifier: 'development', targetInstanceId: 'dev' }, 409);
  const { id } = await request('preview', input);
  await request('prepare', { id, confirmDraft: true, targetIdentifier: 'other' }, 400);
  access = 'MANAGER';
  await stage(id, 409);
  reportedSlug = 'other-dashboard';
  await request('preview', input, 409);
  reportedSlug = 'customer-facing';
  changeIdentity = true;
  await request('preview', input, 409);
  assert.deepEqual(calls, []);
});

test('App-backed and unclassified documents are excluded from targets and cannot be promoted', async () => {
  for (targetHasApp of [true, undefined]) {
    const candidates = await request('targets', { instanceId: 'prod' });
    assert.deepEqual(candidates.map((row: { identifier: string }) => row.identifier), ['development']);
    assert.match((await request('preview', input, 409)).error, /App/);
  }
  targetHasApp = false;
  Object.assign(dev, { app: { url: '/app' } });
  assert.match((await request('preview', input, 409)).error, /App/);
  assert.deepEqual(calls, []);
});

test('the destination custom theme is pinned through review, draft and publication', async () => {
  targetTheme = theme('destination-theme');
  const review = await request('preview', input);
  assert.doesNotMatch(JSON.stringify(review), /source-theme|destination-theme/);
  targetTheme = theme('other-theme');
  await stage(review.id, 409);
  assert.deepEqual(calls, []);
  targetTheme = theme('destination-theme');
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).status, 'draft');
  targetTheme = theme('destination-theme', 'red');
  await publish(id, 409);
  assert.deepEqual(calls, ['PATCH ' + route]);
  prod = draft!;
  draft = undefined;
  assert.equal((await request('verify', { id })).status, 'unverified');
  targetTheme = theme('destination-theme');
  assert.equal((await request('verify', { id })).status, 'verified');
});

// Recreate both historical fingerprints independently of the current writer.
async function olderDraft(withTheme: boolean) {
  targetTheme = theme('original-theme');
  ownerSource = 'folder';
  grantingFolder = 'grant-folder';
  const { id } = await request('preview', input);
  await stage(id);
  const [entry] = readDashboardUpdates();
  assert.equal(entry.approval.version, 2);
  entry.approval.version = 1;
  entry.approval.protectedHash = packageHash({
    identity: entry.receipt.target,
    metadata: packageHash([input.targetIdentifier, metadata, 'restricted']),
    dialect: 'snowflake', model: {}, workbookFiles: {}, queries: [],
    access: [packageHash(['owner', 'user', true, 'OWNER', 'folder', false])],
    themeHash: withTheme ? dashboardThemeFingerprint({ dashboard: { dashboardCustomTheme: targetTheme } }) : undefined,
  });
  saveDashboardUpdates([entry]);
  lockVault();
  unlockVault(password);
  return id;
}

const reconcile = (id: string, status = 200) =>
  request('close', { id, confirmNoDraft: true, confirmLegacyReview: true }, status);

test('a themed older review can close after discard but cannot publish or release a live draft', async () => {
  const id = await olderDraft(false);
  const [receipt] = await request('history', {});
  assert.equal(receipt.requiresReconciliation, true);
  assert.equal(receipt.canPublish, false);
  assert.equal(receipt.status, 'unverified');
  await publish(id, 409);
  await reconcile(id, 409);
  draft = undefined;
  await request('close', { id, confirmNoDraft: true }, 409);
  metadata = 'changed';
  assert.equal((await reconcile(id)).status, 'unverified');
  metadata = 'original';
  const workbook = prod.workbookModelId;
  prod.workbookModelId = 'prod-other-version';
  assert.equal((await reconcile(id)).status, 'unverified');
  prod.workbookModelId = workbook;
  assert.equal((await request('verify', { id })).status, 'unverified');
  assert.equal((await reconcile(id)).status, 'closed');
  assert.deepEqual(calls, ['PATCH ' + route]);
  assert.equal((await stage((await request('preview', input)).id)).status, 'draft');
  assert.equal(readDashboardUpdates()[0].approval.version, 2);
});

test('older published content can reconcile only with the exact workbook and any previously pinned theme', async () => {
  const id = await olderDraft(true);
  const reviewed = draft!;
  prod = { ...reviewed, workbookModelId: 'prod-another-version' };
  draft = undefined;
  assert.equal((await reconcile(id)).status, 'unverified');
  prod = reviewed;
  targetTheme = theme('different-theme');
  assert.equal((await reconcile(id)).status, 'unverified');
  targetTheme = theme('original-theme');
  assert.equal((await request('verify', { id })).status, 'unverified');
  assert.equal((await reconcile(id)).status, 'closed');
  assert.deepEqual(calls, ['PATCH ' + route]);
});

test('draft conflict and foreign edits stop publication and never import or delete', async () => {
  const beforeConflict = await request('preview', input);
  draft = dashboard('prod', 'existing');
  draftBranch = false;
  await request('preview', input, 409);
  draftBranch = null;
  const blocked = await request('preview', input);
  assert.match(blocked.diff.blockers.join(' '), /main draft/);
  await stage(blocked.id, 409);
  assert.equal((await stage(beforeConflict.id)).status, 'conflict');
  assert.deepEqual(calls, []);
  assert.deepEqual(draft, dashboard('prod', 'existing'));
  draft = undefined;
  const { id } = await request('preview', input);
  await stage(id);
  draft = dashboard('prod', 'foreign');
  assert.equal((await publish(id)).status, 'unknown');
  await stage((await request('preview', input)).id, 409);
  assert.deepEqual(calls, ['PATCH ' + route]);
});

test('lost publication response verifies read-only, including after a restart', async () => {
  const { id } = await request('preview', input);
  await stage(id);
  lockVault();
  unlockVault(password);
  lost = true;
  assert.equal((await publish(id)).status, 'verified');
  await publish(id);
  assert.equal(calls.length, 2);
});

test('lost draft response survives restart, blocks duplication, and requires operator reconciliation', async () => {
  failDraft = true;
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).status, 'unknown');
  lockVault();
  unlockVault(password);
  assert.equal((await request('verify', { id })).status, 'unknown');
  await stage((await request('preview', input)).id, 409);
  draft = undefined;
  assert.equal((await request('close', { id, confirmNoDraft: true })).status, 'closed');
  assert.equal(calls.length, 1);
});

test('review mode never publishes, and the off switch still permits verification after editor publication', async () => {
  delete process.env.OMNIKIT_DASHBOARD_UPDATES;
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).canPublish, false);
  await publish(id, 409);
  process.env.OMNIKIT_DASHBOARD_UPDATES = 'off';
  await request('preview', input, 404);
  prod = draft!;
  draft = undefined;
  assert.equal((await request('verify', { id })).status, 'verified');
  assert.deepEqual(calls, ['PATCH ' + route]);
});

test('the server checks exact removal approval and the original production metadata before publication', async () => {
  const initial = await request('preview', input);
  await request('prepare', { id: initial.id, confirmDraft: true, approvedRemovals: ['1'] }, 409);
  assert.equal(calls.length, 0);
  const { id } = await request('preview', input);
  await stage(id);
  metadata = 'changed-owner-or-route';
  await publish(id, 409);
  assert.deepEqual(calls, ['PATCH ' + route]);
  assert.equal((await request('verify', { id })).status, 'unverified');
});

test('a new vault session invalidates unconsumed previews and never starts a draft', async () => {
  const { id } = await request('preview', input);
  lockVault();
  unlockVault(password);
  await stage(id, 409);
  assert.equal(calls.length, 0);
});

test('missing, reused or swapped stable identity stops the release before writing', async () => {
  const { id } = await request('preview', input);
  stable = undefined;
  await request('preview', input, 409);
  stable = sourceStable;
  await request('preview', input, 409);
  stable = 'bdd42b1f-2ea8-4969-aa8b-ba868ee32f89';
  await stage(id, 409);
  assert.deepEqual(calls, []);
});

test('a different baseline version with identical content invalidates the approval', async () => {
  const { id } = await request('preview', input);
  prod.workbookModelId = 'prod-another-version';
  await stage(id, 409);
  assert.deepEqual(calls, []);
});

test('the current main draft must still belong to this dashboard and be current', async () => {
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).status, 'draft');
  draftParent = 'foreign';
  assert.equal((await publish(id)).status, 'unknown');
  draftParent = 'customer-facing';
  assert.equal((await request('verify', { id })).status, 'draft');
  outdated = true;
  assert.equal((await publish(id)).status, 'unknown');
  assert.deepEqual(calls, ['PATCH ' + route]);
});

test('matching content alone cannot confirm another workbook or a remapped URL', async () => {
  const { id } = await request('preview', input);
  assert.equal((await stage(id)).status, 'draft');
  prod = { ...draft!, workbookModelId: 'prod-unreviewed' };
  assert.equal((await request('verify', { id })).status, 'unverified');
  prod = draft!;
  stable = 'bdd42b1f-2ea8-4969-aa8b-ba868ee32f89';
  assert.equal((await request('verify', { id })).status, 'unverified');
});

test('parsed SQL promotion requires exact approval for the reviewed keys before any draft write', async () => {
  const topicName = 'monthly';
  const fields = ['calendar.month', 'calendar.year', 'region.name', 'orders.count', 'orders.units'];
  const sql = 'SELECT ' + fields.map(field => '${' + field + '}').join(', ')
    + ' FROM ${monthly} ORDER BY 1 ASC, 2 ASC, 3 ASC LIMIT 2000';
  for (const state of [dev, prod]) {
    const data = Object.fromEntries(['2', '3'].map(key => [key, {
      type: 'query', topicName, isSql: false, name: state.name + key,
      query: { fields, join_paths_from_topic_name: topicName, userEditedSQL: state === prod && key === '2' ? '' : sql },
    }]));
    Object.assign(state.queryPresentations, { data, order: ['2', '3'] });
    state.containers[0].queryPresentationKeys = ['2', '3'];
  }
  for (const approvedSqlKeys of [undefined, ['2'], ['2', '2'], ['2', '3', '4']]) {
    const preview = await request('preview', input);
    assert.deepEqual(preview.diff.sqlKeys, ['2', '3']);
    assert.doesNotMatch(JSON.stringify(preview), /SELECT|ORDER BY/);
    const failure = await request('prepare', { id: preview.id, confirmDraft: true, approvedRemovals: [], approvedSqlKeys }, 409);
    assert.match(failure.error, /approve exactly/);
  }
  assert.deepEqual(calls, []);
  const { id } = await request('preview', input);
  const receipt = await request('prepare', { id, confirmDraft: true, approvedRemovals: [], approvedSqlKeys: ['2', '3'] });
  assert.equal(receipt.status, 'draft');
  assert.equal((await publish(id)).status, 'verified');
  assert.deepEqual(calls, ['PATCH ' + route, 'POST ' + route + '/publish']);
});
