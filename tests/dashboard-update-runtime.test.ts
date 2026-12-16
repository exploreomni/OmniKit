import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { apiMiddleware } from '../server/apiMiddleware';
import { closeJobStoreForTests } from '../server/services/jobStore';
import { getVaultPath, lockVault, unlockVault, upsertInstance } from '../server/services/nativeVault';
import { OmniClient, OmniClientError, type OmniWriteDispatchGuard } from '../server/services/omniClient';

const keys = ['OMNIKIT_VAULT_PATH', 'OMNIKIT_JOB_HISTORY_PATH', 'OMNIKIT_JOBS_PATH', 'OMNIKIT_DASHBOARD_UPDATES'];
const password = 'fictional update integration passphrase';
const uuid = '9e289981-1061-445f-8533-20e5088b1889';
const sourceStable = 'b56e1f78-eec9-40d0-9c3a-52ddf8d56872';
const route = '/api/v2/documents/customer-facing/draft';
let draftRevision = 0;
let draftParent: string, stable: string | undefined, outdated: boolean;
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
      url: 'https://' + side + '.example.invalid/dashboards/' + (side === 'prod' ? reportedSlug : 'development'),
      connectionId: side + '-connection', folderPath: '/Reports' })),
  }));
  mock.method(proto, 'listModels', async ({ modelId, modelKind }: { modelId: string; modelKind: string }) => {
    const side = modelId.split('-')[0];
    return [{ id: modelId, kind: modelKind, connectionId: side + '-connection', baseModelId: side + '-model' }];
  });
  mock.method(proto, 'getModelYaml', async () => ({ raw: { files: {} }, files: {} }));
  mock.method(proto, 'listDocumentAccessInventory', async () => ({
    pagination: { complete: true }, principals: [{ id: 'group', type: 'userGroup', role: access, accessSource: 'folder' }],
  }));
  mock.method(proto, 'listConnections', async () => ['dev', 'prod'].map(side => ({ id: side + '-connection', dialect: 'snowflake' })));
  mock.method(proto, 'exportDocument', async (slug: string) => {
    const side = slug === 'development' ? 'dev' : 'prod';
    const version = side === 'dev' ? dev.workbookModelId : prod.workbookModelId;
    return { exportVersion: '0.1', document: { name: side + ' title', identifier: slug,
      stableDocumentId: side === 'dev' ? sourceStable : stable, workbookId: version, documentId: changeIdentity ? 'another' : version },
      workbookModel: { id: version, baseModelId: side + '-model', connectionId: side + '-connection' }, queryModels: {},
      dashboard: { queryPresentationCollection: { queryPresentationCollectionMemberships: [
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
        workbookModelId: draft.workbookModelId, branch: null, orgBranch: null,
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

test('draft conflict and foreign edits stop publication and never import or delete', async () => {
  draft = dashboard('prod', 'existing');
  assert.equal((await stage((await request('preview', input)).id)).status, 'conflict');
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
