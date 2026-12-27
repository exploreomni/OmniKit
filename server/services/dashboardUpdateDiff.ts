import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import type { DashboardUpdateDiff } from '../../shared/dashboardUpdate';
import { materializeDashboardSafeCopyDocumentContent, type DashboardSafeCopyQueryPresentation as Tile } from './dashboardSafeCopyContent';
import type { DocumentV2Patch } from './documentsV2';

type Row = Record<string, unknown>;
type Controls = { data: Record<string, Row>; order: string[] };
type Plan = { patches: DocumentV2Patch[]; expected: Row; diff: DashboardUpdateDiff };
export type DashboardQueryBindings = Record<string, { id: string; hash: string }>;
type Options = {
  removeKeys: string[];
  includeDescription?: boolean;
  sourceConnectionId?: string;
  targetConnectionId?: string;
  sourceQueries?: DashboardQueryBindings;
  targetQueries?: DashboardQueryBindings;
};
type Bindings = { modelId: unknown; workbookModelId: unknown; connectionId?: string; queryModels: Map<Row, string>; directQueries: Set<unknown> };
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const modelKey = /^(?:(?:base|shared|workbook)_?)?model_?(?:extension_?)?id$/i;
const tileRef = /^(?:(?:source|target)?queryPresentation(?:Key|Id)|queryIdentifierMapKey|tileKey|tabKey)s?$/i;
const controlRef = /^(?:control|filter)(?:Key|Id)s?$/i;
const presentationLimit = 48;
const settingsKeys = new Set(['controlBar', 'crossfilterEnabled', 'customText', 'facetFilters', 'refreshInterval', 'runQueriesOn']);
const destinationThemeKeys = new Set(['theme', 'themeId', 'customTheme', 'customThemeId', 'dashboardCustomTheme']);

class ReviewRequired extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReviewRequired(message);
}

const extensionFields = ['model_extension_id', 'modelExtensionId'] as const;

function verifiedExtension(query: Row, binding: DashboardQueryBindings[string]) {
  const fields = extensionFields.filter(field => Object.hasOwn(query, field));
  if (fields.length === 1 && text(binding.id) && text(binding.hash) && query[fields[0]] === binding.id) return fields[0];
}

// Compare the paths as well as the values after translating to destination IDs.
// Replacing a tile by key must not drop or change the scope of an existing binding.
function bindingPaths(query: unknown) {
  const paths = new Map<string, unknown>();
  function visit(value: unknown, path: string[]) {
    if (!record(value) && !Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (modelKey.test(key) || key === 'connectionId' || key === 'connection_id') {
        if (child != null) paths.set(JSON.stringify([...path, key]), child);
      } else visit(child, [...path, key]);
    }
  }
  visit(query, []);
  return paths;
}

/** Subsequent chunks target the verified draft workbook. Never rewrite arbitrary matching strings. */
export function bindDraftPatch(patch: DocumentV2Patch, publishedWorkbook: string, draftWorkbook: string): DocumentV2Patch {
  return JSON.parse(JSON.stringify(patch, (key, value) =>
    modelKey.test(key) && value === publishedWorkbook ? draftWorkbook : value));
}

// Only strip server-managed fields on the tile itself. A query-local ID is
// comparable across workbooks only with verified model evidence for that key.
function comparableTiles(value: unknown, queries?: DashboardQueryBindings): unknown {
  if (!record(value) || !record(value.data)) return value;
  return { ...value, data: Object.fromEntries(Object.entries(value.data).map(([key, tile]) => {
    if (!record(tile)) return [key, tile];
    const copy = { ...tile };
    delete copy.model_extension_id;
    delete copy.miniUuid;
    const binding = queries?.[key];
    if (binding && record(tile.query)) {
      const field = verifiedExtension(tile.query, binding);
      if (field) copy.query = { ...tile.query, [field]: ['query-model', key, binding.hash] };
    }
    return [key, copy];
  })) };
}

/** Drafts have their own workbook model. Verify published identity and that binding separately. */
export function dashboardUpdateFingerprint(state: Row, queries?: DashboardQueryBindings): string {
  const { name, description, modelId, abilities, app, controls, settings, containers } = state;
  const content = { name, description, modelId, abilities, app, controls, settings, containers,
    queryPresentations: comparableTiles(state.queryPresentations, queries) };
  const json = JSON.stringify(content, (key, value) => {
    if (modelKey.test(key) && text(value) && value === state.workbookModelId && value !== modelId) return '$workbook';
    return record(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value;
  });
  return createHash('sha256').update(json).digest('hex');
}

/** Only the final chunk may remove tiles or replace layout, settings or controls. */
export function dashboardUpdateIntermediates(state: Row, patches: DocumentV2Patch[], queries?: DashboardQueryBindings): string[] {
  const current = structuredClone(state);
  const presentations = current.queryPresentations as { data: Row; order: string[] };
  return patches.slice(0, -1).map(patch => {
    const part = patch.queryPresentations;
    check(Object.keys(patch).length === 1 && record(part) && record(part.data)
      && Object.values(part.data).every(record), 'An intermediate draft patch contains an unexpected change.');
    Object.assign(presentations.data, part.data);
    if (Array.isArray(part.order)) presentations.order = part.order;
    return dashboardUpdateFingerprint(current, queries);
  });
}

// This is a structural screen for existing SQL tiles, not a SQL parser.
// The operator must review the actual saved SQL and approve these exact tile keys.
function editedSql(tile: Tile) {
  const sql = tile.query?.userEditedSQL;
  if (sql == null || sql === '') return false;
  check(text(sql) && /^(?:select|with)\b/i.test(sql.trimStart())
    && !sql.trimEnd().replace(/;$/, '').includes(';')
    && !/\b(?:insert|update|delete|truncate|create|alter|drop|merge|grant|revoke|execute|call|copy|unload|into)\b/i.test(sql),
  'Review this SQL in Omni. Only a single SELECT or WITH query can be considered for an existing SQL tile.');
  return true;
}

// Match the whole semantic projection, including the precise field tokens and
// topic. A previously saved expression does not make a semantic tab raw SQL.
function parsedProjection(previous: Tile, next: Tile): false | 'projection' | 'filter-removed' {
  const name = next.topicName;
  if (!text(name) || !/^[A-Za-z_][\w/]*$/.test(name)) return false;
  for (const tile of [previous, next]) {
    if (tile.isSql !== false || (tile.type ?? 'query') !== 'query' || tile.topicName !== name
      || tile.query?.join_paths_from_topic_name !== name
      || extensionFields.some(field => tile.query?.[field] != null)) return false;
  }
  const fields = next.query?.fields;
  const sql = next.query?.userEditedSQL;
  if (!text(sql) || !Array.isArray(fields) || new Set(fields).size !== fields.length
    || !fields.every(field => text(field) && /^[A-Za-z_][\w/]*\.[A-Za-z_]\w*(?:\[\w+\])?$/.test(field))) return false;
  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').replace(/ ?, ?/g, ',');
  const prior = previous.query?.userEditedSQL;
  const projection = /^select (\S+) from (\S+) (.+)$/i.exec(normalize(sql));
  if (!projection || projection[1] !== fields.map(field => '${' + field + '}').join(',')
    || projection[2] !== '${' + name + '}') return false;
  if (fields.length === 5 && /^order by 1 asc,2 asc,3 asc limit 2000$/i.test(projection[3])) {
    return prior === '' || (text(prior) && normalize(prior) === normalize(sql)) ? 'projection' : false;
  }
  if (fields.length !== 2 || !same(previous.query?.fields, fields) || !text(prior)
    || !/^order by 1 asc$/i.test(projection[3])) return false;
  const existing = /^select (\S+) from (\S+) (where \$\{[A-Za-z_][\w/]*\.[A-Za-z_]\w*(?:\[\w+\])?\} = 1 )?order by 1 asc$/i.exec(normalize(prior));
  if (!existing || existing[1] !== projection[1] || existing[2] !== projection[2]) return false;
  return existing[3] ? 'filter-removed' : 'projection';
}

function content(state: Row) {
  check(text(state.modelId) && !state.app, 'Choose a dashboard with a verified shared model.');
  const { name, description, controls, settings, containers } = state;
  const parsed = materializeDashboardSafeCopyDocumentContent({
    name, description, controls, settings, containers, queryPresentations: comparableTiles(state.queryPresentations),
  });
  for (const tile of Object.values(parsed.queryPresentations.data)) {
    const sql = editedSql(tile);
    check((sql ? (!tile.type || tile.type === 'sql' || tile.type === 'query')
      : (!tile.type || ['query', 'blank', 'linked'].includes(tile.type)) && !tile.isSql)
      && !tile.editingModelObjectName && !tile.editingModelObjectNameChange,
    'Workbook-local logic, uploads and non-portable tiles need separate review.');
    if (!sql && (tile.type === 'query' || tile.query)) {
      check(tile.type !== 'linked' && tile.type !== 'blank' && tile.query && Array.isArray(tile.query.fields)
        && tile.query.fields.length, 'A tile is missing its complete semantic query or uses an unsupported query shape.');
    }
    if (tile.sourceQueryPresentationKey) {
      check(parsed.queryPresentations.data[tile.sourceQueryPresentationKey].type !== 'linked',
        'A linked tile must point directly to a query. Review linked tiles before updating.');
    }
  }
  return parsed;
}

// Key the mapping by the detached query object itself. A matching string in
// another tile, nested query, chart or control cannot inherit this evidence.
function queryModels(state: Row, tiles: Record<string, Tile>, source?: DashboardQueryBindings, target?: DashboardQueryBindings) {
  const models = new Map<Row, string>();
  for (const [key, binding] of Object.entries(source ?? {})) {
    const query = tiles[key]?.query;
    const destination = target?.[key];
    check(query && verifiedExtension(query, binding) && binding.id !== state.modelId && binding.id !== state.workbookModelId
      && destination && destination.hash === binding.hash && text(destination.id),
    'A query-local model does not match the verified tile and model definitions. Review its binding first.');
    models.set(query, destination.id);
  }
  return models;
}

// The model readiness check proves shared dependencies separately. Only
// detached, bounded content returned by the materializer is modified here.
function bindContent(value: unknown, source: Bindings, target: Bindings): void {
  if (typeof value === 'string') {
    check(source === target || !/(?:\/(?:dashboards?|workbooks?|documents?|embed|login)\/|\.omniapp\.co\b|[?&](?:nonce|signature)=|javascript:)/i.test(value),
      'Review dashboard navigation and embed links in the destination before updating.');
    return;
  }
  if (Array.isArray(value)) return value.forEach(item => bindContent(item, source, target));
  if (!record(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (source.queryModels.has(value) && extensionFields.some(field => field === key)) {
      value[key] = source.queryModels.get(value);
      continue;
    }
    if (key === 'connectionId' || key === 'connection_id') {
      check(source.directQueries.has(value) && text(child) && child === source.connectionId && text(target.connectionId),
        'The query connection does not match the verified dashboard connection. Review its binding first.');
      value[key] = target.connectionId;
      continue;
    }
    if (child == null) continue;
    const field = key.replaceAll('_', '').toLowerCase();
    if (field === 'usereditedsql') {
      check(key === 'userEditedSQL' && source.directQueries.has(value), 'Unexpected SQL location. Review this tile in Omni.');
    }
    if (modelKey.test(key)) {
      const workbook = field === 'workbookmodelid' || field === 'modelextensionid'
        || (field === 'modelid' && child !== source.modelId && child === source.workbookModelId);
      const binding = workbook ? 'workbookModelId' : 'modelId';
      check(text(child) && child === source[binding] && text(target[binding]),
        'A query refers to an unverified model. Resolve the model binding before updating.');
      value[key] = target[binding];
    } else {
      check(!/^(?:sql|rawsql|queryview|localfields|workbookfields|foreignmodelid|fileuploadid|branchid|connectionid|folderid|(?:dashboard|document|workbook)(?:id|identifier))$/.test(field),
        'Resolve workbook-local logic, uploads or document references before updating.');
      bindContent(child, source, target);
    }
  }
}

// Keep the relative order and slots of destination-only items while applying
// the source order to the remaining slots. Repeating this merge is idempotent.
function mergeOrder(source: string[], target: string[], keep: Set<string>): string[] {
  let i = 0;
  const result: string[] = [];
  for (const id of target) {
    if (keep.has(id)) result.push(id);
    else if (i < source.length) result.push(source[i++]);
  }
  return result.concat(source.slice(i));
}

function controls(value: unknown): Controls {
  if (value === undefined || (Array.isArray(value) && !value.length)) return { data: {}, order: [] };
  const message = 'Controls require stable IDs and a complete, unambiguous order.';
  check(record(value) && record(value.data) && Array.isArray(value.order)
    && Object.keys(value).every(k => k === 'data' || k === 'order'), message);
  const { data, order } = value;
  check(order.length === Object.keys(data).length && new Set(order).size === order.length
    && order.every(k => text(k) && Object.hasOwn(data, k) && record(data[k])), message);
  return { data: data as Record<string, Row>, order };
}

function mergeControls(incoming: Controls, current: Controls, patch: DocumentV2Patch, diff: DashboardUpdateDiff): Controls {
  const keep = new Set(current.order.filter(id => !Object.hasOwn(incoming.data, id)));
  const order = mergeOrder(incoming.order, current.order, keep);
  const retainedTiles = new Set(diff.retained);
  const removedTiles = new Set(diff.removed);
  const changes: Record<string, Row> = {};
  for (const id of incoming.order) {
    const old = Object.hasOwn(current.data, id) ? current.data[id] : undefined;
    const next = mergeLayout(incoming.data[id], old, retainedTiles, removedTiles) as Row;
    if (same(old, next)) continue;
    if (old) {
      for (const key of ['id', 'name', 'label', 'type', 'field', 'fieldName', 'filterName', 'parameterName', 'urlParameter', 'urlParameterName']) {
        check(same(old[key], next[key]), 'A filter name, parameter or field changed. Verify the existing embed binding first.');
      }
    } else {
      check(![...keep].some(k => (next.name && current.data[k].name === next.name)
        || (next.label && current.data[k].label === next.label)), 'A filter has a different ID. Confirm its mapping before updating.');
    }
    changes[id] = next;
  }
  const reordered = !same(order, current.order);
  if (Object.keys(changes).length || reordered) {
    patch.controls = { ...(Object.keys(changes).length ? { data: changes } : {}), ...(reordered ? { order } : {}) };
    diff.sections.push('Controls');
  }
  return { data: { ...current.data, ...changes }, order };
}

function walk(value: unknown, visit: (row: Row) => void): void {
  if (Array.isArray(value)) value.forEach(item => walk(item, visit));
  if (!record(value)) return;
  visit(value);
  Object.values(value).forEach(child => walk(child, visit));
}

function validateReferences(layout: unknown, filters: Controls, tiles: Record<string, Tile>, keep = new Set<string>()): string[] {
  const instances = new Set<string>();
  const protectedRefs: string[] = [];
  walk(layout, row => {
    if (row.type === 'reference') check(text(row.referenceKey), 'A layout reference has no stable tile or control key.');
    if (row.type === 'query') check(text(row.id) && Object.hasOwn(tiles, row.id), 'A query placement points to a missing tile.');
    if (record(row.metadata) && row.metadata.attachedQueryKey != null) {
      const key = row.metadata.attachedQueryKey;
      check(text(key) && Object.hasOwn(tiles, key), 'An attached query points to a missing tile.');
    }
    if ('instanceKey' in row) {
      check(text(row.instanceKey) && !instances.has(row.instanceKey), 'Layout instance keys must be unique.');
      instances.add(row.instanceKey);
    }
  });
  const inspect = (value: unknown, location: string) => walk(value, row => {
    for (const [key, value] of Object.entries(row)) {
      if (value == null) continue;
      const name = key.replaceAll('_', '');
      const isControl = controlRef.test(name) || (name === 'referenceKey' && row.referenceType === 'control');
      const isPage = /^(?:target)?pageKey$/i.test(name);
      if (!isControl && !isPage && !tileRef.test(name) && name !== 'referenceKey') continue;
      const references = name.endsWith('s') ? value : [value];
      check(Array.isArray(references) && references.every(id => text(id)
        && (isPage ? instances.has(id) : Object.hasOwn(isControl ? filters.data : tiles, id))),
      'A layout, control or linked tile points to a missing tile, page or filter. Repair its reference first.');
      for (const id of references) {
        if (!isControl && !isPage && keep.has(id)) protectedRefs.push(JSON.stringify([location, row.instanceKey, key, id]));
      }
    }
  });
  inspect(layout, 'layout');
  for (const [id, control] of Object.entries(filters.data)) inspect(control, 'control-' + id);
  for (const [id, tile] of Object.entries(tiles)) inspect(tile, 'tile-' + id);
  return protectedRefs.sort();
}

// A saved copy can have distinct placement IDs. Match a single flat group by
// unique query references and one Markdown sibling, never by position or title.
function alignSimpleLayout(incoming: Row[], current: Row[]) {
  const group = (rows: Row[]) => rows.length === 1 && rows[0].type === 'grid'
    && Array.isArray(rows[0].children) ? rows[0] : undefined;
  const nextGrid = group(incoming), oldGrid = group(current);
  if (!!nextGrid !== !!oldGrid) return;
  const next = nextGrid ? nextGrid.children as unknown[] : incoming;
  const old = oldGrid ? oldGrid.children as unknown[] : current;
  if (!next.length || next.length !== old.length || !next.some(row => record(row) && row.type === 'markdown')) return;
  const key = (row: Row) => row.type === 'markdown' ? 'markdown'
    : row.type === 'reference' && row.referenceType !== 'control' && text(row.referenceKey)
      ? JSON.stringify([row.referenceType, row.referenceKey]) : undefined;
  const index = (rows: unknown[]) => {
    const byKey = new Map<string, Row>();
    for (const row of rows) {
      if (!record(row) || !text(row.instanceKey)) return;
      const stable = key(row);
      if (!stable || byKey.has(stable)) return;
      byKey.set(stable, row);
    }
    return byKey;
  };
  const after = index(next), before = index(old);
  if (!after || !before || after.size < 2 || ![...after.keys()].every(id => before.has(id))) return;
  const pairs: [Row, Row][] = [...after].map(([id, row]) => [row, before.get(id)!]);
  if (nextGrid && oldGrid) pairs.push([nextGrid, oldGrid]);
  const moved = pairs.filter(([row, previous]) => row.instanceKey !== previous.instanceKey);
  if (!moved.length) return;
  for (const [row, previous] of moved) {
    check(text(row.instanceKey) && text(previous.instanceKey)
      && !pairs.some(([other, original]) => other !== row && original.instanceKey === row.instanceKey),
    'A layout placement changed its binding. Review the layout in Omni.');
    row.instanceKey = previous.instanceKey;
  }
}

// Native inline text has no tab identity. Merging its old and new placements
// duplicates obsolete cards. Replace only when every occupied binding matches.
function nativePlacements(layout: Row[], keys: string[]): string[] | undefined {
  const occupied: string[] = [];
  const queries = new Set<string>();
  let inline = false;
  // Allow rearranging siblings, but keep each binding on its original page path.
  function visit(node: unknown, pages: readonly string[]): boolean {
    if (!record(node) || !text(node.instanceKey) || node.referenceKey != null) return false;
    const attached = record(node.metadata) ? node.metadata.attachedQueryKey : undefined;
    if (attached != null) {
      if (!text(attached) || !keys.includes(attached)) return false;
      occupied.push(JSON.stringify(['attached', pages, node.instanceKey, attached]));
    }
    if (node.containerType === 'page') {
      occupied.push(JSON.stringify(['page', pages, node.instanceKey]));
      return node.children == null && visit(node.container, [...pages, node.instanceKey]);
    }
    if (node.container != null) return false;
    if (node.containerType === 'grid' || node.containerType === 'stack') {
      return Array.isArray(node.children) && node.children.every(child => visit(child, pages));
    }
    if (node.children != null) return false;
    if (node.type === 'inline-text') {
      inline = true;
      return true;
    }
    if (node.type !== 'query' || !text(node.id) || !keys.includes(node.id)) return false;
    occupied.push(JSON.stringify(['query', pages, node.instanceKey, node.id, node.as]));
    queries.add(node.id);
    return true;
  }
  if (!layout.every(node => visit(node, [])) || !inline || !keys.length || queries.size !== keys.length) return undefined;
  return occupied.sort();
}

// A supplied layout is a full replacement. Merge siblings by stable instance
// key, never by title or by array offset. A single unkeyed grid can still be
// reconciled by its explicit queryPresentationKeys.
function mergeLayout(next: unknown, old: unknown, keep: Set<string>, removed: Set<string>, field = ''): unknown {
  if (same(next, old) || old === undefined) return next;
  if (record(next) && record(old)) {
    check(!keep.has(String(old.referenceKey)) || next.referenceKey === old.referenceKey,
      'A layout change would displace a retained production tile.');
    return Object.fromEntries(Object.entries(next).map(([key, value]) =>
      [key, mergeLayout(value, old[key], keep, removed, key)]));
  }
  if (!Array.isArray(next) || !Array.isArray(old) || !old.length) return next;
  if (tileRef.test(field) && old.every(text) && next.every(text)) return mergeOrder(next, old, keep);
  if (next.length === 1 && old.length === 1 && record(next[0]) && record(old[0])
    && !next[0].instanceKey && !old[0].instanceKey && next[0].type === old[0].type) {
    return [mergeLayout(next[0], old[0], keep, removed)];
  }
  if (![...old, ...next].some(item => record(item) && 'instanceKey' in item)) return next;
  const message = 'The layouts do not share stable placement keys. Review the layout mapping first.';
  const index = (items: unknown[]) => new Map(items.map(item => {
    check(record(item) && text(item.instanceKey), message);
    return [item.instanceKey, item] as const;
  }));
  const before = index(old);
  const after = index(next);
  if ([...before].some(([id, item]) => item.type === 'markdown' && !after.has(id))) {
    check(![...after].some(([id, item]) => item.type === 'markdown' && !before.has(id)),
      'Markdown placements cannot be paired safely. Review the layout mapping in Omni.');
  }
  const retained = new Set<string>();
  for (const [id, item] of before) {
    if (after.has(id) || removed.has(String(item.referenceKey))) continue;
    check(!text(item.referenceKey) || keep.has(item.referenceKey) || item.referenceType === 'control', message);
    retained.add(id);
  }
  check(!retained.size || [...after.keys()].some(id => before.has(id)), message);
  return mergeOrder([...after.keys()], [...before.keys()], retained).map(id =>
    retained.has(id) ? before.get(id) : mergeLayout(after.get(id), before.get(id), keep, removed));
}

function topic(tile: Tile) {
  const names = new Set([tile.topicName, tile.query?.topicName, tile.query?.topic, tile.query?.topic_name].filter(text));
  check(names.size <= 1, 'A tile has conflicting topic references. Confirm the shared topic before updating.');
  return [...names][0];
}

export function buildDashboardUpdateDiff(source: Row, target: Row, options: Options): Plan {
  const diff: DashboardUpdateDiff = { added: [], changed: [], retained: [], removed: [], sections: [], warnings: [], blockers: [] };
  try {
    const incoming = content(source);
    const current = content(target);
    const from = incoming.queryPresentations;
    const to = current.queryPresentations;
    const remove = new Set(options.removeKeys);
    check(Array.isArray(options.removeKeys) && remove.size === options.removeKeys.length
      && options.removeKeys.every(k => text(k) && Object.hasOwn(to.data, k) && !Object.hasOwn(from.data, k)),
    'Only reviewed destination-only tile keys can be removed. Refresh the review.');
    for (const key of to.order) {
      if (!from.data[key]) (remove.has(key) ? diff.removed : diff.retained).push(key);
    }
    check(!from.order.length || !to.order.length || from.order.some(k => to.data[k]),
      'No stable tile keys match. Confirm tile lineage before updating.');
    const sourceBindings = { modelId: source.modelId, workbookModelId: source.workbookModelId, connectionId: options.sourceConnectionId,
      directQueries: new Set<unknown>(Object.values(from.data).map(tile => tile.query)),
      queryModels: queryModels(source, from.data, options.sourceQueries, options.targetQueries) };
    const targetBindings = { modelId: target.modelId, workbookModelId: target.workbookModelId, connectionId: options.targetConnectionId,
      directQueries: new Set<unknown>(Object.values(to.data).map(tile => tile.query)),
      queryModels: queryModels(target, to.data, options.targetQueries, options.targetQueries) };
    check(!diff.removed.some(key => options.targetQueries?.[key]), 'Removing a query-local model requires separate review in Omni.');
    bindContent([from.data, incoming.controls, incoming.settings, incoming.containers,
      options.includeDescription ? incoming.description : undefined], sourceBindings, targetBindings);
    bindContent([to.data, current.controls, current.settings, current.containers], targetBindings, targetBindings);
    const unmatchedNames = new Set([...diff.retained, ...diff.removed].map(key => to.data[key].name?.trim().toLowerCase()));
    const changed: [string, Tile | null][] = [];
    for (const key of from.order) {
      const next = from.data[key];
      const old = to.data[key];
      const nextTopic = topic(next);
      if (same(old, next)) continue;
      if (editedSql(next) || (old && editedSql(old))) {
        const existingSql = old && editedSql(old) && old.isSql === next.isSql
          && (old.isSql === true || (old.isSql == null && old.type === 'sql'));
        const projection = old && !existingSql && parsedProjection(old, next);
        check(old && editedSql(next) && (existingSql || projection)
          && text(options.sourceConnectionId) && text(options.targetConnectionId),
          `Tile ${key} needs a matching saved SQL tile or supported topic projection on both verified connections. Review it in Omni.`);
        if (projection === 'filter-removed') {
          diff.warnings.push(`Tile ${key} removes a production SQL filter. More rows may be visible. Check the results for restricted viewers before approving this change.`);
        }
        (diff.sqlKeys ??= []).push(key);
      }
      // V2 replaces a whole presentation by key. Even a title edit would
      // resend the published query ID into a draft with its own model.
      check(!options.sourceQueries?.[key] && !options.targetQueries?.[key],
        `Tile ${key} uses a query-local model. Edit that tile separately in Omni.`);
      if (old) {
        check((old.type ?? 'query') === (next.type ?? 'query') && topic(old) === nextTopic && (!old.query || next.query),
          `Tile ${key} changes type or topic. Confirm the mapping before updating.`);
        check(same(bindingPaths(old.query), bindingPaths(next.query)),
          `Tile ${key} changes its model or connection binding. Review it in Omni before updating.`);
        diff.changed.push(key);
      } else {
        check(!next.name || !unmatchedNames.has(next.name.trim().toLowerCase()),
          `Tile ${key} shares a title with a different destination key. Confirm its lineage first.`);
        diff.added.push(key);
      }
      changed.push([key, next]);
    }
    const keep = new Set(diff.retained);
    const order = mergeOrder(from.order, to.order.filter(k => !remove.has(k)), keep);
    const reordered = !same(order, to.order);
    if (reordered) diff.sections.push('Tab order');
    const tiles = { ...to.data, ...from.data };
    for (const key of remove) delete tiles[key];
    const patch: DocumentV2Patch = {};
    const expected = structuredClone(target);
    if (options.includeDescription && incoming.description !== undefined && incoming.description !== current.description) {
      patch.description = expected.description = incoming.description;
      diff.sections.push(incoming.description?.trim() ? 'Description' : 'Clear description');
    }
    const sourceControls = controls(incoming.controls);
    const targetControls = controls(current.controls);
    const merged = mergeControls(sourceControls, targetControls, patch, diff);
    if (patch.controls) expected.controls = merged;
    const settings: Row = {};
    for (const [key, value] of Object.entries(incoming.settings ?? {})) {
      if (destinationThemeKeys.has(key)) continue;
      const old = current.settings?.[key];
      const next = record(value) && record(old) ? { ...old, ...value } : value;
      if (same(old, next)) continue;
      check(settingsKeys.has(key),
        'A changed dashboard setting needs separate review.');
      settings[key] = next;
    }
    if (Object.keys(settings).length) {
      patch.settings = settings;
      expected.settings = { ...current.settings, ...settings };
      diff.sections.push('Settings');
    }
    validateReferences(incoming.containers, sourceControls, from.data);
    const protectedRefs = validateReferences(current.containers, targetControls, to.data, keep);
    const native = !diff.added.length && !diff.removed.length && !diff.retained.length
      && !sourceControls.order.length && !targetControls.order.length
      ? nativePlacements(incoming.containers, from.order) : undefined;
    const replace = native && same(native, nativePlacements(current.containers, to.order));
    if (!replace && !same(incoming.containers, current.containers)) {
      walk([incoming.containers, current.containers], row => {
        check(row.type !== 'inline-text',
          'Inline cards require matching query placements and attachments on the same pages, with no controls. Confirm the layout in Omni before replacing them.');
      });
    }
    if (!replace) alignSimpleLayout(incoming.containers, current.containers);
    const layout = replace ? incoming.containers : mergeLayout(incoming.containers, current.containers, keep, remove);
    check(same(protectedRefs, validateReferences(layout, merged, tiles, keep)),
      'The update would lose a production-only placement or filter binding. Review the layout first.');
    if (!same(layout, current.containers)) {
      if (replace) diff.warnings.push('The source layout replaces the destination layout, including its inline text cards. Review the source before preparing the draft.');
      expected.containers = patch.containers = layout;
      diff.sections.push('Layout');
    }
    const raw = expected.queryPresentations as { data: Row; order: string[] };
    for (const [key, tile] of changed) raw.data[key] = tile;
    for (const key of remove) delete raw.data[key];
    raw.order = order;
    const patches: DocumentV2Patch[] = [];
    // Resolve linked presentations after their inputs. Each intermediate
    // order includes only existing keys. Apply final order, layout and
    // removals together once all newly referenced keys exist.
    changed.sort((a, b) => Number(a[1]?.type === 'linked') - Number(b[1]?.type === 'linked'));
    const present = new Set(to.order);
    while (changed.length > presentationLimit) {
      const chunk = changed.splice(0, presentationLimit);
      const previousSize = present.size;
      for (const [id] of chunk) present.add(id);
      patches.push({ queryPresentations: {
        data: Object.fromEntries(chunk), ...(present.size !== previousSize ? { order: [...present] } : {}),
      } });
    }
    for (const key of diff.removed) changed.push([key, null]);
    if (changed.length || reordered) patch.queryPresentations = {
      ...(changed.length ? { data: Object.fromEntries(changed) } : {}), ...(reordered ? { order } : {}),
    };
    if (Object.keys(patch).length) patches.push(patch);
    if (diff.changed.length || diff.removed.length) diff.warnings.push('Changed tiles can receive new internal IDs. Check direct links and navigation.');
    if (diff.sqlKeys?.length) diff.warnings.push('Review the saved SQL for tiles ' + diff.sqlKeys.join(', ')
      + ' in Omni. Confirm it is read-only and appropriate for the destination connection. OmniKit does not execute it.');
    if (patches.length) diff.warnings.push('Verify existing filter parameters and restricted viewer behavior in the embedding application.');
    return { patches, expected, diff };
  } catch (error) {
    diff.blockers.push(error instanceof ReviewRequired ? error.message
      : 'The dashboard contains unsupported content, an invalid tile order or an unresolved dependency. Review it in Omni.');
    return { patches: [], expected: target, diff };
  }
}
