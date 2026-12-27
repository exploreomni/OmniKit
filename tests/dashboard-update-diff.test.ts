import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindDraftPatch, buildDashboardUpdateDiff, dashboardUpdateFingerprint, dashboardUpdateIntermediates,
  type DashboardQueryBindings } from '../server/services/dashboardUpdateDiff';
import type { DocumentV2Patch } from '../server/services/documentsV2';

type Row = Record<string, unknown>;
const plan = (source: Row, target: Row, removeKeys: string[] = []) => buildDashboardUpdateDiff(source, target, { removeKeys });

function dashboard(id: string, order = ['1']) {
  const modelId = id + '-shared';
  const workbookModelId = id + '-local';
  const data: Record<string, Row> = Object.fromEntries(order.map(key => [key, {
    type: 'query', name: 'Tile ' + key, query: { fields: ['example.count'], modelId, baseModelId: modelId, workbookModelId },
    topicName: 'example', visConfig: { type: 'table' }, model_extension_id: workbookModelId, miniUuid: id + key,
  }]));
  return {
    identifier: id, name: id + ' dashboard', modelId, workbookModelId, folderId: id + '-folder',
    ownerId: id + '-owner', description: id + ' description', abilities: { canDownload: id === 'source' },
    queryPresentations: { data, order }, controls: { data: {} as Record<string, Row>, order: [] as string[] },
    settings: {} as Row, containers: [{ type: 'grid', queryPresentationKeys: order }] as Row[],
  };
}

function queryModels(state: ReturnType<typeof dashboard>, prefix: string): DashboardQueryBindings {
  const bindings: DashboardQueryBindings = {};
  for (const [key, field] of [['4', 'model_extension_id'], ['5', 'modelExtensionId']]) {
    const query = state.queryPresentations.data[key].query as Row;
    const id = prefix + '-query-' + key;
    query[field] = id;
    bindings[key] = { id, hash: key.repeat(64) };
  }
  return bindings;
}

// Simulate the documented shallow merges, including replacement by tile key.
function apply(target: ReturnType<typeof dashboard>, patches: DocumentV2Patch[]) {
  const state = structuredClone(target);
  for (const patch of patches) {
    for (const name of ['queryPresentations', 'controls'] as const) {
      const section = patch[name] as { data?: Record<string, Row | null>; order?: string[] } | undefined;
      for (const [key, value] of Object.entries(section?.data ?? {})) {
        if (value === null) delete state[name].data[key];
        else state[name].data[key] = value;
      }
      if (section?.order) state[name].order = section.order;
    }
    Object.assign(state.settings, patch.settings);
    if (patch.containers) state.containers = patch.containers as Row[];
  }
  return state;
}

test('a title or transport metadata difference needs no draft, and unrelated target content stays put', () => {
  const source = dashboard('source', ['1', '2']);
  const target = dashboard('target', ['1', '9', '2']);
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.retained, ['9']);
  assert.deepEqual(result.patches, []);
  assert.deepEqual(result.expected, target);
});

test('edits retarget only known model references, preserve production metadata and support a second release', () => {
  const source = dashboard('source', ['1', '2']);
  const target = dashboard('target', ['1', '2']);
  const before = structuredClone(target);
  for (const type of ['bar', 'line']) {
    source.queryPresentations.data['2'].visConfig = { type };
    const result = plan(source, target);
    assert.deepEqual(result.diff.blockers, []);
    assert.deepEqual(result.diff.changed, ['2']);
    assert.deepEqual(result.patches, [{ queryPresentations: { data: { '2': {
      type: 'query', name: 'Tile 2', topicName: 'example', visConfig: { type },
      query: { fields: ['example.count'], modelId: target.modelId, baseModelId: target.modelId, workbookModelId: target.workbookModelId },
    } } } }]);
    assert.deepEqual(target, before);
    assert.deepEqual(result.expected, apply(target, result.patches));
    assert.deepEqual(plan(source, result.expected).patches, []);
    Object.assign(target, result.expected);
    Object.assign(before, structuredClone(target));
  }
  assert.match(JSON.stringify(source.queryPresentations.data['2'].query), /source-shared/);
});

test('a replacement cannot discard or switch an existing query binding', () => {
  const target = dashboard('target');
  for (const change of [{ workbookModelId: null }, { modelId: 'source-local' }, { nested: { modelId: 'source-shared' } }]) {
    const source = dashboard('source');
    Object.assign(source.queryPresentations.data['1'].query as Row, change);
    const result = plan(source, target);
    assert.match(result.diff.blockers.join(' '), /binding/);
    assert.deepEqual(result.patches, []);
  }
});

test('a source theme never replaces destination settings when other fields change', () => {
  const source = dashboard('source');
  const target = dashboard('target');
  source.settings = { customThemeId: 'source-theme', crossfilterEnabled: true };
  target.settings = { customThemeId: 'destination-theme' };
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.patches, [{ settings: { crossfilterEnabled: true } }]);
  assert.deepEqual(result.expected.settings, { customThemeId: 'destination-theme', crossfilterEnabled: true });
});

test('query connection references require exact independently verified bindings on both sides', () => {
  for (const field of ['connection_id', 'connectionId']) {
    const source = dashboard('source');
    const target = dashboard('target');
    const query = source.queryPresentations.data['1'].query as Row;
    const old = target.queryPresentations.data['1'].query as Row;
    query[field] = 'dev-connection';
    old[field] = 'prod-connection';
    source.queryPresentations.data['1'].name = 'Updated';
    const options = { removeKeys: [], sourceConnectionId: 'dev-connection', targetConnectionId: 'prod-connection' };
    const result = buildDashboardUpdateDiff(source, target, options);
    assert.deepEqual(result.diff.blockers, []);
    assert.deepEqual(apply(target, result.patches).queryPresentations.data['1'].query, old);
    assert.doesNotMatch(JSON.stringify(result.patches), /dev-connection/);
    for (const change of [{ sourceConnectionId: undefined }, { targetConnectionId: undefined },
      { sourceConnectionId: 'other' }, { targetConnectionId: 'other' }]) {
      const blocked = buildDashboardUpdateDiff(source, target, { ...options, ...change });
      assert.match(blocked.diff.blockers.join(' '), /connection/);
      assert.deepEqual(blocked.patches, []);
    }
    old[field] = 'other';
    assert.ok(buildDashboardUpdateDiff(source, target, options).diff.blockers.length);
  }
});

test('verified equivalent query models on other tiles produce no edit and never enter a title patch', () => {
  const source = dashboard('source', ['1', '4', '5']);
  const target = dashboard('target', ['1', '4', '5']);
  const sourceQueries = queryModels(source, 'source');
  const targetQueries = queryModels(target, 'target');
  const options = { removeKeys: [], sourceQueries, targetQueries };
  const noop = buildDashboardUpdateDiff(source, target, options);
  assert.deepEqual(noop.diff.blockers, []);
  assert.deepEqual(noop.patches, []);
  source.queryPresentations.data['1'].name = 'Updated title';
  const result = buildDashboardUpdateDiff(source, target, options);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.changed, ['1']);
  assert.equal(result.patches.length, 1);
  assert.doesNotMatch(JSON.stringify(result.patches), /source-query|target-query|model_extension_id|modelExtensionId/);
  const applied = apply(target, result.patches);
  assert.deepEqual(applied, result.expected);
  for (const key of ['4', '5']) assert.deepEqual(applied.queryPresentations.data[key], target.queryPresentations.data[key]);
  assert.equal((source.queryPresentations.data['4'].query as Row).model_extension_id, sourceQueries['4'].id);
  const draft = structuredClone(applied);
  const draftQueries = queryModels(draft, 'draft');
  const hash = dashboardUpdateFingerprint(result.expected, targetQueries);
  assert.equal(dashboardUpdateFingerprint(draft, draftQueries), hash);
  assert.notEqual(dashboardUpdateFingerprint(draft), hash);
  assert.notEqual(dashboardUpdateFingerprint(draft, targetQueries), hash);
  assert.notEqual(dashboardUpdateFingerprint(draft, { ...draftQueries, '4': { ...draftQueries['4'], hash: 'different' } }), hash);
  (draft.queryPresentations.data['4'].query as Row).fields = ['example.other'];
  assert.notEqual(dashboardUpdateFingerprint(draft, draftQueries), hash);
});

test('unverified, conflicting, nested or changed query-local models cannot be patched', () => {
  const source = dashboard('source', ['1', '4', '5']);
  const target = dashboard('target', ['1', '4', '5']);
  const sourceQueries = queryModels(source, 'source');
  const targetQueries = queryModels(target, 'target');
  const options = { removeKeys: [], sourceQueries, targetQueries };
  source.queryPresentations.data['1'].name = 'Updated title';
  for (const change of [
    { sourceQueries: undefined }, { targetQueries: undefined },
    { sourceQueries: { ...sourceQueries, '4': sourceQueries['5'] } },
    { targetQueries: { ...targetQueries, '4': { ...targetQueries['4'], hash: 'different' } } },
    { targetQueries: { ...targetQueries, '4': { ...targetQueries['4'], id: 'stale' } } },
  ]) {
    const result = buildDashboardUpdateDiff(source, target, { ...options, ...change });
    assert.ok(result.diff.blockers.length);
    assert.deepEqual(result.patches, []);
  }
  for (const change of [{ filters: { model_extension_id: sourceQueries['4'].id } },
    { modelExtensionId: sourceQueries['4'].id }, { fields: ['example.other'] }]) {
    const altered = structuredClone(source);
    Object.assign(altered.queryPresentations.data['4'].query as Row, change);
    const result = buildDashboardUpdateDiff(altered, target, options);
    assert.ok(result.diff.blockers.length);
    assert.deepEqual(result.patches, []);
  }
  source.queryPresentations.data['4'].name = 'Bound title';
  assert.ok(buildDashboardUpdateDiff(source, target, options).diff.blockers.length);
  const retained = buildDashboardUpdateDiff(dashboard('source'), target, { removeKeys: [], targetQueries });
  assert.deepEqual(retained.diff.blockers, []);
  assert.deepEqual(retained.diff.retained, ['4', '5']);
  const removal = buildDashboardUpdateDiff(dashboard('source'), target, { removeKeys: ['4'], targetQueries });
  assert.ok(removal.diff.blockers.length);
  assert.deepEqual(removal.patches, []);
});

test('intermediate draft hashes account for verified query models without changing nested IDs', () => {
  const target = dashboard('target', ['1', '4', '5']);
  const targetQueries = queryModels(target, 'target');
  const source = dashboard('source', Array.from({ length: 55 }, (_, i) => String(i + 1)));
  const sourceQueries = queryModels(source, 'source');
  const result = buildDashboardUpdateDiff(source, target, { removeKeys: [], sourceQueries, targetQueries });
  assert.deepEqual(result.diff.blockers, []);
  assert.equal(result.patches.length, 2);
  const [hash] = dashboardUpdateIntermediates(target, result.patches, targetQueries);
  const draft = apply(target, [result.patches[0]]);
  const draftQueries = queryModels(draft, 'draft');
  assert.equal(hash, dashboardUpdateFingerprint(draft, draftQueries));
  const published = apply(target, [result.patches[0]]);
  (draft.queryPresentations.data['4'].query as Row).nested = { model_extension_id: draftQueries['4'].id };
  (published.queryPresentations.data['4'].query as Row).nested = { model_extension_id: targetQueries['4'].id };
  assert.notEqual(dashboardUpdateFingerprint(draft, draftQueries), dashboardUpdateFingerprint(published, targetQueries));
});

test('a full replacement layout and tab order include retained keys, and only explicit removals send null', () => {
  const source = dashboard('source', ['2', '1', '3']);
  const target = dashboard('target', ['1', '9', '2', '8']);
  const result = plan(source, target, ['8']);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.added, ['3']);
  assert.deepEqual(result.diff.retained, ['9']);
  assert.deepEqual(result.diff.removed, ['8']);
  const merged = apply(target, result.patches);
  assert.deepEqual(merged, result.expected);
  assert.deepEqual(merged.queryPresentations.order, ['2', '9', '1', '3']);
  assert.deepEqual(merged.containers[0].queryPresentationKeys, merged.queryPresentations.order);
  assert.equal(merged.queryPresentations.data['8'], undefined);
  assert.deepEqual(merged.queryPresentations.data['9'], target.queryPresentations.data['9']);
  assert.deepEqual(plan(source, merged).patches, []);
  const reverse = plan(target, merged, ['3']);
  assert.deepEqual(reverse.diff.blockers, []);
  assert.equal(dashboardUpdateFingerprint(apply(merged, reverse.patches)), dashboardUpdateFingerprint(target));
  for (const keys of [['8', '8'], ['1'], ['404']]) {
    const rejected = plan(source, target, keys);
    assert.ok(rejected.diff.blockers.length);
    assert.deepEqual(rejected.patches, []);
  }
});

test('a nested keyed layout keeps a destination-only placement and supports reviewed removal', () => {
  const source = dashboard('source');
  const target = dashboard('target', ['1', '2']);
  const child = (id: string) => ({ type: 'reference', referenceKey: id, instanceKey: 'place-' + id });
  source.containers = [{ instanceKey: 'main', type: 'grid', children: [{ ...child('1'), width: 8 }] }];
  target.containers = [{ instanceKey: 'main', type: 'grid', children: [child('1'), child('2')] }];
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.patches, [{ containers: [{ instanceKey: 'main', type: 'grid', children: [{ ...child('1'), width: 8 }, child('2')] }] }]);
  const removal = plan(source, target, ['2']);
  assert.deepEqual(removal.expected.containers, source.containers);
  source.containers = [];
  const dropped = plan(source, target);
  assert.ok(dropped.diff.blockers.length);
  assert.deepEqual(dropped.patches, []);
});

test('controls patch by ID and settings preserve unrelated production defaults', () => {
  const source = dashboard('source');
  const target = dashboard('target', ['1', '2']);
  const control = { name: 'Filter', targetQueryPresentationKey: '1' };
  source.controls = { data: { f: { ...control, defaultValue: 'new' } }, order: ['f'] };
  target.controls = { data: { f: { ...control, defaultValue: 'old' }, g: { targetQueryPresentationKey: '2' } }, order: ['g', 'f'] };
  source.settings = { crossfilterEnabled: true, controlBar: { fixed: true } };
  target.settings = { refreshInterval: 90, controlBar: { collapsible: true } };
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.patches, [{ controls: { data: source.controls.data },
    settings: { crossfilterEnabled: true, controlBar: { fixed: true, collapsible: true } } }]);
  assert.deepEqual(result.expected, apply(target, result.patches));
  assert.deepEqual(plan(source, result.expected).patches, []);
  assert.ok(plan(source, target, ['2']).diff.blockers.length);
  source.controls.data.f.name = 'Changed parameter';
  assert.ok(plan(source, target).diff.blockers.length);
});

test('a production-only tile retains its filter binding and a linked tile cannot lose its source', () => {
  const source = dashboard('source');
  const target = dashboard('target', ['1', '2', '3']);
  source.controls = { data: { f: { name: 'Filter', queryPresentationKeys: ['1'] } }, order: ['f'] };
  target.controls = { data: { f: { name: 'Filter', queryPresentationKeys: ['1', '2'] } }, order: ['f'] };
  target.queryPresentations.data['3'] = { type: 'linked', name: 'Summary', sourceQueryPresentationKey: '2' };
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.patches, []);
  const removal = plan(source, target, ['2']);
  assert.ok(removal.diff.blockers.length);
  assert.deepEqual(removal.patches, []);
});

test('a linked tile and new control can be added without changing unrelated control IDs or order', () => {
  const source = dashboard('source', ['1', '3']);
  const target = dashboard('target');
  source.queryPresentations.data['3'] = { type: 'linked', name: 'Summary', sourceQueryPresentationKey: '1' };
  source.controls = { data: { n: { name: 'New', targetQueryPresentationKey: '1' } }, order: ['n'] };
  target.controls = { data: { p: { name: 'Existing', targetQueryPresentationKey: '1' } }, order: ['p'] };
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.added, ['3']);
  const merged = apply(target, result.patches);
  assert.deepEqual(merged, result.expected);
  assert.deepEqual(merged.controls.order, ['p', 'n']);
  assert.deepEqual(merged.controls.data.p, target.controls.data.p);
  assert.deepEqual(plan(source, merged).patches, []);
});

test('incompatible mappings, broken references and unverified content return no executable patch', () => {
  const target = dashboard('target', ['1', '2']);
  const edits: Array<(source: ReturnType<typeof dashboard>) => void> = [
    s => { s.queryPresentations.order = ['1', '1']; },
    s => { s.queryPresentations.data['3'].name = 'Tile 2'; },
    s => { s.queryPresentations.data['1'].topicName = 'different'; },
    s => { s.queryPresentations.data['1'].query = { fields: ['example.count'], modelId: 'unknown' }; },
    s => { s.queryPresentations.data['1'].query = { fields: ['example.count'], sql: 'unreviewed' }; },
    s => { s.queryPresentations.data['1'].visConfig = { href: 'https://source.invalid/dashboards/source' }; },
    s => { s.queryPresentations.data['1'].visConfig = { permissions: ['unreviewed'] }; },
    s => { s.queryPresentations.data['1'] = { type: 'linked', sourceQueryPresentationKey: '999' }; },
    s => { s.queryPresentations.data['1'] = { type: 'foreign', foreignModelId: 'other' }; },
    s => { s.queryPresentations.data['1'] = { type: 'csv', fileUploadId: 'upload' }; },
    s => { s.containers = [{ instanceKey: 'dup' }, { instanceKey: 'dup' }]; },
    s => { s.containers = [{ type: 'reference' }]; },
    s => { s.containers = [{ type: 'reference', referenceKey: '99' }]; },
    s => { s.containers = [{ controlId: 'missing' }]; },
    s => { s.controls = { data: { f: { targetQueryPresentationKey: '404' } }, order: ['f'] }; },
  ];
  for (const edit of edits) {
    const source = dashboard('source', ['1', '3']);
    edit(source);
    const result = plan(source, target);
    assert.ok(result.diff.blockers.length, String(edit));
    assert.deepEqual(result.patches, []);
    assert.deepEqual(result.expected, target);
    assert.doesNotMatch(JSON.stringify(result.diff), /source\.invalid|unreviewed/);
  }
  assert.ok(plan(dashboard('source', ['3']), target).diff.blockers.length);
});

test('large edits chunk changed records only and apply the final order and layout last', () => {
  const source = dashboard('source', Array.from({ length: 101 }, (_, i) => String(i + 1)));
  const target = dashboard('target');
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.equal(result.patches.length, 3);
  const [first, second, last] = result.patches;
  const named = bindDraftPatch({ ...second, controls: { label: target.workbookModelId } }, target.workbookModelId, 'draft-workbook');
  const next = (named.queryPresentations as { data: Record<string, Row> }).data['50'].query as Row;
  assert.equal(next.workbookModelId, 'draft-workbook');
  assert.equal(next.modelId, target.modelId);
  assert.deepEqual(named.controls, { label: target.workbookModelId });
  assert.doesNotMatch(JSON.stringify(second), /draft-workbook/);
  assert.deepEqual(Object.keys(first), ['queryPresentations']);
  assert.equal(Object.keys((first.queryPresentations as { data: Row }).data).length, 48);
  assert.deepEqual((first.queryPresentations as { order: string[] }).order, source.queryPresentations.order.slice(0, 49));
  assert.deepEqual(last.containers, source.containers);
  assert.deepEqual(result.expected, apply(target, result.patches));
  assert.deepEqual(dashboardUpdateIntermediates(target, result.patches),
    [dashboardUpdateFingerprint(apply(target, [first])), dashboardUpdateFingerprint(apply(target, [first, second]))]);
  assert.deepEqual(target.queryPresentations.order, ['1']);
  assert.deepEqual(dashboardUpdateIntermediates(target, [last]), []);
});

test('draft fingerprints ignore transport metadata and managed IDs but detect content, order and permissions drift', () => {
  const state = dashboard('target', ['1', '2']);
  const draft = { ...dashboard('target', ['1', '2']), draftOf: { identifier: 'target' }, updatedAt: 'later', workbookModelId: 'draft-local' };
  const tile = draft.queryPresentations.data['1'];
  tile.miniUuid = 'generated';
  tile.model_extension_id = 'draft-local';
  for (const item of Object.values(draft.queryPresentations.data)) {
    item.query = { workbookModelId: 'draft-local', fields: ['example.count'], baseModelId: state.modelId, modelId: state.modelId };
  }
  const hash = dashboardUpdateFingerprint(state);
  assert.equal(dashboardUpdateFingerprint(draft), hash);
  for (const change of [{ name: 'Other' }, { description: 'Other' }, { modelId: 'other' }, { abilities: {} },
    { containers: [] }, { controls: {} }, { queryPresentations: { ...draft.queryPresentations, order: ['2', '1'] } }]) {
    assert.notEqual(dashboardUpdateFingerprint({ ...draft, ...change }), hash);
  }
  tile.visConfig = { type: 'table', style: 'changed' };
  assert.notEqual(dashboardUpdateFingerprint(draft), hash);
});

function projectionPair() {
  const topic = 'example_monthly';
  const fields = ['calendar.period[month]', 'region.county', 'orders.status', 'orders.units', 'orders.amount'];
  const sql = 'SELECT\n  ' + fields.map(name => '${' + name + '}').join(',\n  ')
    + '\nFROM ${' + topic + '}\nORDER BY 1 ASC, 2 ASC, 3 ASC\nLIMIT 2000';
  const build = (side: string) => {
    const state = dashboard(side, ['2', '3']);
    for (const [key, tile] of Object.entries(state.queryPresentations.data)) {
      delete tile.model_extension_id;
      delete tile.miniUuid;
      Object.assign(tile, { name: side + ' tile ' + key, type: 'query', isSql: false, topicName: topic, query: {
        connectionId: side + '-connection', join_paths_from_topic_name: topic, fields: [...fields],
        userEditedSQL: side === 'target' && key === '2' ? '' : sql,
      } });
    }
    return state;
  };
  return { source: build('source'), target: build('target'), sql,
    options: { removeKeys: [], sourceConnectionId: 'source-connection', targetConnectionId: 'target-connection' } };
}

test('empty to parsed five-field projection stays topic-bound and both edited tabs require SQL approval', () => {
  const { source, target, sql, options } = projectionPair();
  const result = buildDashboardUpdateDiff(source, target, options);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.changed, ['2', '3']);
  assert.deepEqual(result.diff.sqlKeys, ['2', '3']);
  assert.doesNotMatch(JSON.stringify(result.diff), /SELECT|ORDER BY/);
  const merged = apply(target, result.patches);
  for (const key of ['2', '3']) {
    const tile = merged.queryPresentations.data[key];
    const query = tile.query as Row;
    assert.equal(tile.isSql, false);
    assert.equal(query.connectionId, 'target-connection');
    assert.equal(query.userEditedSQL, sql);
    assert.equal(query.join_paths_from_topic_name, tile.topicName);
    assert.ok(!('model_extension_id' in tile) && !('model_extension_id' in query));
  }
  assert.deepEqual(buildDashboardUpdateDiff(source, merged, options).patches, []);
});

test('projection exception refuses raw SQL, missing topic evidence and changes outside the approved shape', () => {
  const changes: Array<(tile: Row, q: Row, sql: string) => void> = [
    tile => { tile.isSql = true; },
    tile => { delete tile.isSql; },
    tile => { tile.type = 'sql'; },
    tile => { tile.topicName = 'different'; },
    (_, q) => { delete q.join_paths_from_topic_name; },
    (_, q) => { q.join_paths_from_topic_name = 'different'; },
    (_, q) => { q.fields = (q.fields as string[]).slice(1); },
    (_, q) => { q.fields = (q.fields as string[]).reverse(); },
    (_, q) => { q.connectionId = 'foreign'; },
    (_, q) => { q.model_extension_id = 'foreign'; },
    ...['SELECT * FROM warehouse', 'SELECT 1', 'SELECT 1; DELETE FROM foo'].map(value =>
      (_: Row, q: Row) => { q.userEditedSQL = value; }),
    ...[['region.county', 'other.county'], ['example_monthly', 'other_topic'],
      ['${orders.units}', '1 AS units'], ['ORDER BY', 'WHERE 1=1 ORDER BY'], ['3 ASC', '3 DESC'],
      ['2000', '2001'], ['LIMIT', '-- extra\nLIMIT'], ['2000', '2000 UNION SELECT 1']].map(([from, to]) =>
      (_: Row, q: Row, sql: string) => { q.userEditedSQL = sql.replace(from, to); }),
  ];
  for (const edit of changes) {
    const { source, target, sql, options } = projectionPair();
    const tile = source.queryPresentations.data['2'];
    edit(tile, tile.query as Row, sql);
    const result = buildDashboardUpdateDiff(source, target, options);
    assert.ok(result.diff.blockers.length, String(edit));
    assert.deepEqual(result.patches, []);
  }
  for (const edit of [{ isSql: true }, { topicName: null }, { isSql: undefined }]) {
    const { source, target, options } = projectionPair();
    Object.assign(target.queryPresentations.data['2'], edit);
    assert.ok(buildDashboardUpdateDiff(source, target, options).diff.blockers.length);
  }
});

test('an existing parsed tab stays bound to the same two fields and topic when removing a filter', () => {
  const { source, target, options } = projectionPair();
  const sql = 'SELECT ${calendar.period[month]}, ${orders.units} FROM ${example_monthly} ORDER BY 1 ASC';
  for (const state of [source, target]) {
    const query = state.queryPresentations.data['3'].query as Row;
    query.fields = ['calendar.period[month]', 'orders.units'];
    query.userEditedSQL = state === source ? sql : sql.replace('ORDER BY', 'WHERE ${orders.active} = 1 ORDER BY');
  }
  const result = buildDashboardUpdateDiff(source, target, options);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.sqlKeys, ['2', '3']);
  assert.match(result.diff.warnings.join(' '), /Tile 3 removes a production SQL filter.*More rows/);
  assert.doesNotMatch(JSON.stringify(result.diff), /orders\.active|WHERE|SELECT/);
  const unfiltered = structuredClone(target);
  Object.assign(unfiltered.queryPresentations.data['3'].query as Row, { userEditedSQL: sql });
  assert.doesNotMatch(buildDashboardUpdateDiff(source, unfiltered, options).diff.warnings.join(' '), /removes a production SQL filter/);
  for (const edit of [{ userEditedSQL: 'SELECT * FROM other' }, { join_paths_from_topic_name: 'different' },
    { userEditedSQL: sql + ' LIMIT 30' }, { fields: ['calendar.period[month]', 'orders.amount'] }]) {
    const invalid = structuredClone(source);
    Object.assign(invalid.queryPresentations.data['3'].query as Row, edit);
    const rejected = buildDashboardUpdateDiff(invalid, target, options);
    assert.ok(rejected.diff.blockers.length);
    assert.deepEqual(rejected.patches, []);
  }
  source.queryPresentations.data['3'].isSql = true;
  assert.ok(buildDashboardUpdateDiff(source, target, options).diff.blockers.length);
});

test('existing raw SQL tiles require review and cannot become semantic tabs', () => {
  const { source, target, options } = projectionPair();
  for (const state of [source, target]) {
    const tile = state.queryPresentations.data['3'];
    tile.isSql = true;
    (tile.query as Row).userEditedSQL = state === source ? 'SELECT 2' : 'SELECT 1';
  }
  const result = buildDashboardUpdateDiff(source, target, options);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.diff.sqlKeys, ['2', '3']);
  source.queryPresentations.data['3'].isSql = false;
  assert.ok(buildDashboardUpdateDiff(source, target, options).diff.blockers.length);
});

function inlineLayout(side: string, count: number, tab = '1', placement = 'query-slot'): Row[] {
  const cards = Array.from({ length: count }, (_, i) => ({
    instanceKey: side + '-group-' + i, containerType: 'stack', children: [
      { type: 'inline-text', instanceKey: side + '-text-' + i, content: '## ' + side + i },
    ],
  }));
  return [{ containerType: 'stack', instanceKey: 'header', children: [] },
    { containerType: 'page', instanceKey: 'page', container: {
      containerType: 'grid', instanceKey: 'grid', children: [
        ...cards, { containerType: 'stack', instanceKey: 'section', metadata: { attachedQueryKey: tab },
          children: [{ type: 'query', instanceKey: placement, id: tab, as: 'chart' }] },
      ],
    } }];
}

test('native layout adopts the reviewed source text once for identical occupied query placements', () => {
  for (const count of [2, 4]) {
    const source = dashboard('source'), target = dashboard('target');
    source.containers = inlineLayout('new', count);
    target.containers = inlineLayout('old', 2);
    target.settings = { customThemeId: 'keep-this-theme' };
    const result = plan(source, target);
    assert.deepEqual(result.diff.blockers, []);
    assert.match(result.diff.warnings.join(' '), /replaces.*inline text/);
    assert.deepEqual(result.patches, [{ containers: source.containers }]);
    const updated = apply(target, result.patches);
    assert.deepEqual(updated.containers, source.containers);
    assert.deepEqual(updated.settings, target.settings);
    assert.deepEqual(updated.queryPresentations, target.queryPresentations);
    assert.deepEqual(plan(source, updated).patches, []);
  }
});

function twoPageLayout() {
  return ['1', '2'].map(id => ({
    containerType: 'page', instanceKey: 'page-' + id, container: {
      containerType: 'grid', instanceKey: 'grid-' + id, children: [
        { type: 'query', instanceKey: 'chart-' + id, id, as: 'chart' },
        { containerType: 'stack', instanceKey: 'group-' + id, metadata: { attachedQueryKey: id },
          children: [{ type: 'inline-text', instanceKey: 'text-' + id, content: 'Summary' }] },
      ] as Row[],
    },
  }));
}

test('native layout blocks cross-page query or attachment swaps even when all placement IDs match', () => {
  const target = dashboard('target', ['1', '2']);
  target.containers = twoPageLayout();
  for (const index of [0, 1]) {
    const source = dashboard('source', ['1', '2']);
    const pages = twoPageLayout();
    const [left, right] = pages.map(page => page.container.children);
    [left[index], right[index]] = [right[index], left[index]];
    source.containers = pages;
    const result = plan(source, target);
    assert.match(result.diff.blockers.join(' '), /same pages/);
    assert.deepEqual(result.patches, []);
  }
});

test('native layout supports same-page rearrangement and page reordering without changing bindings', () => {
  const source = dashboard('source', ['1', '2']), target = dashboard('target', ['1', '2']);
  target.containers = twoPageLayout();
  const pages = twoPageLayout();
  pages[0].container.children.reverse();
  source.containers = pages.reverse();
  const result = plan(source, target);
  assert.deepEqual(result.diff.blockers, []);
  assert.deepEqual(result.patches, [{ containers: source.containers }]);
});

test('native layout rejects hidden query placements outside the page container or below a leaf', () => {
  const target = dashboard('target', ['1', '2']);
  target.containers = twoPageLayout();
  for (const location of ['page', 'leaf']) {
    const source = dashboard('source', ['1', '2']);
    const pages = twoPageLayout();
    const parent = location === 'page' ? pages[0] : pages[0].container.children[0];
    Object.assign(parent, { children: [{ type: 'query', instanceKey: 'extra', id: '2', as: 'chart' }] });
    source.containers = pages;
    const result = plan(source, target);
    assert.ok(result.diff.blockers.length);
    assert.deepEqual(result.patches, []);
  }
});

test('automatic native layout adoption requires identical query keys, occupied IDs and no destination-only controls', () => {
  const source = dashboard('source');
  source.containers = inlineLayout('new', 4);
  for (const layout of [inlineLayout('old', 2, '2'), inlineLayout('old', 2, '1', 'different')]) {
    const target = dashboard('target');
    target.containers = layout;
    const result = plan(source, target);
    assert.ok(result.diff.blockers.length);
    assert.deepEqual(result.patches, []);
  }
  for (const keys of [['1'], ['1', '2']]) {
    const target = dashboard('target', keys);
    target.containers = inlineLayout('old', 2);
    if (keys.length === 1) target.controls = { data: { keep: { name: 'Keep' } }, order: ['keep'] };
    const result = plan(source, target);
    assert.doesNotMatch(result.diff.warnings.join(' '), /replaces.*inline text/);
    assert.ok(result.diff.blockers.length);
    assert.deepEqual(result.patches, []);
    assert.notDeepEqual(result.expected.containers, source.containers);
  }
});

test('malformed source layout cannot fall back to merging obsolete cards', () => {
  for (const field of ['id', 'attachedQueryKey', 'type']) {
    const source = dashboard('source'), target = dashboard('target');
    source.containers = inlineLayout('new', 4);
    target.containers = inlineLayout('old', 2);
    const grid = source.containers[1].container as Row;
    const section = (grid.children as Row[]).at(-1)!;
    if (field === 'attachedQueryKey') (section.metadata as Row).attachedQueryKey = '2';
    else (section.children as Row[])[0][field] = '2';
    const result = plan(source, target);
    assert.ok(result.diff.blockers.length);
    assert.deepEqual(result.patches, []);
  }
});
