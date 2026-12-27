import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DashboardUpdateInput, DashboardUpdatePreview, DashboardUpdateTarget } from '../../shared/dashboardUpdate';
import { dashboardReferenceIdentifier } from './dashboardDocumentLookup';
import { authoredSnapshot, packageHash } from './dashboardPackagePlan';
import { extraViewFiles, readUpdateSchema, unusedGeneratedViews } from './dashboardUpdateSchema';
import { dashboardThemeFingerprint, loadDashboardLocalModel, loadDashboardPackage, type DashboardPackageLocalModel } from './dashboardPackageTransport';
import { dashboardSourceFieldReferences } from './dashboardSourceEvidence';
import { dashboardWorkbookHasAuthoredDefinitions } from './dashboardWorkbookCopy';
import { planDashboardPackageDependencies } from './dashboardPackageDependencies';
import { buildDashboardUpdateDiff, dashboardUpdateFingerprint, type DashboardQueryBindings } from './dashboardUpdateDiff';
import { DashboardUpdateError, readSnapshot, type DashboardUpdateApproval, type DashboardUpdateEntry } from './dashboardUpdateStore';
import { getInstance, VAULT_SESSION_ABORT_SIGNAL, type SavedInstance } from './nativeVault';
import { OmniClient, type OmniDocumentRecord } from './omniClient';

export const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(v);
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const origin = (instance: SavedInstance) => new URL(instance.baseUrl).origin;

export function savedInstance(id: string, role: 'source' | 'destination') {
  const instance = getInstance(id);
  if (!instance || (instance.role !== 'both' && instance.role !== role)) {
    throw new DashboardUpdateError('The saved instance is unavailable or its role does not allow this operation.');
  }
  return instance;
}

export function credentials(input: DashboardUpdateInput, restore = false) {
  const target = savedInstance(input.targetInstanceId, 'destination');
  const instances = restore ? [target] : [savedInstance(input.sourceInstanceId, 'source'), target];
  return packageHash(instances.map(row => [row.id, row.role, row.baseUrl, row.apiKey]));
}

export function parseUpdateInput(raw: Record<string, unknown>): DashboardUpdateInput {
  const { sourceInstanceId, sourceConnectionId, sourceIdentifier, targetInstanceId, targetIdentifier, removeKeys, includeDescription } = raw;
  if (!identifier(sourceInstanceId) || !identifier(sourceConnectionId) || !identifier(sourceIdentifier)
    || !identifier(targetInstanceId) || typeof targetIdentifier !== 'string' || targetIdentifier.length > 2048
    || !Array.isArray(removeKeys) || removeKeys.length > 500 || !removeKeys.every(key => identifier(key))
    || (includeDescription !== undefined && typeof includeDescription !== 'boolean')
    || new Set(removeKeys).size !== removeKeys.length) {
    throw new DashboardUpdateError('Choose one source dashboard and one published destination dashboard.', 400);
  }
  const target = savedInstance(targetInstanceId, 'destination');
  const source = savedInstance(sourceInstanceId, 'source');
  let slug: string;
  try {
    if (/[?#]/.test(targetIdentifier)) throw new Error();
    slug = dashboardReferenceIdentifier(targetIdentifier, target.baseUrl);
  } catch {
    throw new DashboardUpdateError('Use the destination dashboard identifier or its ordinary dashboard link without parameters.', 400);
  }
  if (origin(source) === origin(target) && sourceIdentifier === slug) {
    throw new DashboardUpdateError('Select a different production dashboard. The source is read-only.');
  }
  return { sourceInstanceId, sourceConnectionId, sourceIdentifier, targetInstanceId, targetIdentifier: slug, removeKeys: removeKeys.sort(),
    ...(includeDescription ? { includeDescription: true } : {}) };
}

function inventoryTarget(instance: SavedInstance, doc: OmniDocumentRecord): DashboardUpdateTarget {
  return {
    identifier: doc.identifier, name: doc.name, folder: doc.folderPath || 'Top level',
    connectionId: doc.connectionId || '', url: origin(instance) + '/dashboards/' + doc.identifier,
    ...(uuid(doc.updateEvidence?.stableDocumentId) ? { stableDocumentId: doc.updateEvidence.stableDocumentId } : {}),
    ...(doc.baseModelId ? { modelId: doc.baseModelId } : {}),
  };
}

const nonApp = (doc: OmniDocumentRecord) => doc.hasApp === false && doc.type?.trim().toLowerCase() !== 'app';
const eligible = (doc: OmniDocumentRecord) => doc.hasDashboard === true && nonApp(doc) && !doc.deleted
  && !!doc.name && identifier(doc.identifier) && identifier(doc.connectionId);

export async function listUpdateTargets(instanceId: string, signal?: AbortSignal) {
  const instance = savedInstance(instanceId, 'destination');
  const inventory = await new OmniClient(instance, { signal }).listDocumentInventory({ includeUpdateEvidence: true });
  if (!inventory.pagination.complete) throw new DashboardUpdateError('The dashboard list is incomplete.');
  return inventory.documents.filter(eligible).map(doc => inventoryTarget(instance, doc));
}

function tileChanges(before: Record<string, unknown>, after: Record<string, unknown>, keys: string[]) {
  const tile = (state: Record<string, unknown>, key: string) => {
    const group = state.queryPresentations;
    const row = record(group) && record(group.data) ? group.data[key] : undefined;
    return record(row) ? row : {};
  };
  return keys.map(key => {
    const previous = tile(before, key);
    const next = tile(after, key);
    const changes = [['name', 'Title'], ['subTitle', 'Subtitle'], ['description', 'Description'], ['query', 'Query'],
      ['resultConfig', 'Results'], ['filterOrder', 'Filter order'], ['aiConfig', 'AI settings'], ['automaticVis', 'Automatic visualization'],
      ['prefersChart', 'Chart preference'],
      ['visConfig', 'Visualization'], ['topicName', 'Topic'], ['sourceQueryPresentationKey', 'Linked tile']]
      .filter(([field]) => !isDeepStrictEqual(previous[field], next[field])).map(([, label]) => label);
    if (!isDeepStrictEqual(previous, next) && !changes.length) changes.push('Presentation settings');
    return { key, before: typeof previous.name === 'string' ? previous.name.slice(0, 254) : undefined,
      after: typeof next.name === 'string' ? next.name.slice(0, 254) : undefined, changes };
  });
}

// A publish promotes a different workbook version. The slug addresses the
// document, stableDocumentId identifies it, and workbookModelId pins a revision.
export function publishedIdentity(slug: string, state: Record<string, unknown>, payload: Record<string, unknown>) {
  const native = payload.document;
  const dashboard = payload.dashboard;
  if (!record(native) || !record(dashboard) || native.identifier !== slug || state.draftOf
    || (state.identifier != null && state.identifier !== slug)
    || (dashboard.identifier != null && dashboard.identifier !== slug)
    || !uuid(native.stableDocumentId) || [state.modelId, state.workbookModelId, dashboard.id].includes(native.stableDocumentId)
    || [native.stable_document_id, state.stableDocumentId, dashboard.stableDocumentId]
      .some(value => value != null && value !== native.stableDocumentId)
    || !identifier(state.workbookModelId) || native.workbookId !== state.workbookModelId
    || [native.documentId, native.workbook_id, dashboard.workbookId, dashboard.workbook_id, state.workbookId]
      .some(value => value != null && value !== state.workbookModelId)
    || [native.sharedModelId, dashboard.sharedModelId].some(value => value != null && value !== state.modelId)) {
    throw new DashboardUpdateError('The dashboard URL, stable document ID and current workbook could not be verified together.');
  }
  return native.stableDocumentId;
}

function queryReferences(state: Record<string, unknown>) {
  const group = state.queryPresentations;
  if (!record(group) || !record(group.data)) throw new DashboardUpdateError('Missing dashboard query presentations.');
  const refs = new Map<string, string>();
  for (const [key, tile] of Object.entries(group.data)) {
    if (!record(tile) || !record(tile.query)) continue;
    const id = tile.query.model_extension_id ?? tile.query.modelExtensionId;
    if (id == null || id === state.workbookModelId || id === state.modelId) continue;
    if (!identifier(key) || !identifier(id) || refs.size >= 500
      || (tile.query.model_extension_id != null && tile.query.modelExtensionId != null)) {
      throw new DashboardUpdateError('A query has an ambiguous local model binding.');
    }
    refs.set(key, id);
  }
  return refs;
}

function queryBindings(refs: Map<string, string>, models: DashboardPackageLocalModel[]): DashboardQueryBindings {
  const local = new Map(models.filter(row => row.scope === 'query').map(row => [row.sourceModelId, packageHash(row.files)]));
  if (new Set(refs.values()).size !== local.size || [...refs.values()].some(id => !local.has(id))) {
    throw new DashboardUpdateError('The published tiles and local query models disagree.');
  }
  return Object.fromEntries([...refs].map(([key, id]) => [key, { id, hash: local.get(id)! }]));
}

// Verify the complete group of tiles sharing each local model, even when two
// independent models have identical YAML. Only their version IDs may change.
function queryStructure(queries: DashboardQueryBindings) {
  const groups = new Map<string, string[]>();
  for (const [key, { id }] of Object.entries(queries)) {
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(key);
  }
  return [...groups.values()].map(keys => packageHash([keys.sort(), queries[keys[0]].hash])).sort();
}

export async function draftBindings(client: OmniClient, draft: Record<string, unknown>, connectionId: string,
  approval: DashboardUpdateApproval): Promise<DashboardQueryBindings> {
  const refs = queryReferences(draft);
  const ids = new Set(refs.values());
  if (!identifier(draft.workbookModelId) || !identifier(draft.modelId)
    || ids.size !== new Set(Object.values(approval.targetQueries).map(row => row.id)).size) {
    throw new DashboardUpdateError('The draft has different local model bindings.');
  }
  const workbook = await loadDashboardLocalModel(client, draft.workbookModelId, 'workbook', draft.modelId, connectionId);
  if (packageHash(workbook.files) !== approval.workbookFilesHash) {
    throw new DashboardUpdateError('Workbook definitions changed in the draft.');
  }
  const models: DashboardPackageLocalModel[] = [];
  for (const id of ids) {
    models.push(await loadDashboardLocalModel(client, id, 'query', draft.workbookModelId, connectionId));
  }
  const queries = queryBindings(refs, models);
  if (!isDeepStrictEqual(queryStructure(queries), queryStructure(approval.targetQueries))) {
    throw new DashboardUpdateError('The draft has different query definitions or tile bindings.');
  }
  return queries;
}

export async function readPublished(instance: SavedInstance, slug: string, production: boolean, signal?: AbortSignal) {
  const client = new OmniClient(instance, { signal });
  const [inventory, state] = await Promise.all([
    client.listDocumentInventory({ includeLabels: true, includeUpdateEvidence: true }), client.getDocumentStateV2(slug),
  ]);
  const matches = inventory.documents.filter(doc => doc.identifier === slug);
  const doc = matches[0];
  if (doc && (!nonApp(doc) || state.app != null)) {
    throw new DashboardUpdateError('Choose a dashboard that Omni can confirm has no App attached.');
  }
  if (!inventory.pagination.complete || matches.length !== 1 || !eligible(doc) || !Array.isArray(state.containers)
    || !doc.updateEvidence?.pathMatches || state.name !== doc.name || state.draftOf || (state.identifier && state.identifier !== slug)
    || !identifier(state.modelId) || !identifier(state.workbookModelId)
    || (doc.baseModelId && doc.baseModelId !== state.modelId)) {
    throw new DashboardUpdateError('The selected published dashboard, connection or model could not be verified. Select it again.');
  }

  const pkg = await loadDashboardPackage(client, slug, signal, state);
  if (pkg.connectionId !== doc.connectionId) throw new DashboardUpdateError('The dashboard connection changed. Review again.');
  const stableDocumentId = publishedIdentity(slug, state, pkg.exportPayload);
  if (doc.updateEvidence.stableDocumentId && doc.updateEvidence.stableDocumentId !== stableDocumentId) {
    throw new DashboardUpdateError('The selected dashboard now points to a different document.');
  }
  const identity = { ...inventoryTarget(instance, doc), stableDocumentId, modelId: state.modelId };
  const [model, connections, access] = await Promise.all([
    client.getModelYaml(pkg.sharedModelId, { mode: 'combined', fullyResolved: false, includeChecksums: true }),
    client.listConnections(),
    production ? client.listDocumentAccessInventory(slug).catch(() => {
      signal?.throwIfAborted();
      throw new DashboardUpdateError('The destination access list could not be verified. Check inherited and direct permissions before reviewing again.');
    }) : undefined,
  ]);
  const dialect = connections.find(row => row.id === pkg.connectionId && !row.deletedAt)?.dialect;
  if (!dialect || (production && !access?.pagination.complete)) throw new DashboardUpdateError('The connection or production access list could not be verified.');
  const files = authoredSnapshot(model).files;
  const workbookFiles = pkg.localModels.find(local => local.scope === 'workbook')!.files;
  const queries = queryBindings(queryReferences(state), pkg.localModels);
  const themeHash = production ? dashboardThemeFingerprint(pkg.exportPayload) : undefined;
  const protectedFields = {
    identity, metadata: doc.updateEvidence.metadataHash, folderId: doc.folderId, labels: doc.labels?.slice().sort(),
    dialect, model: files, workbookFiles, queries: queryStructure(queries), abilities: state.abilities,
  };
  const accessHashes = (includeFolders: boolean) => access?.principals.map(principal => {
    const { id, type, isOwner, role, accessSource, accessBoost, folderInfo } = principal;
    const fields = [id, type, isOwner, role, accessSource, accessBoost];
    if (includeFolders && accessSource === 'folder') fields.push(folderInfo?.id ?? '');
    return packageHash(fields);
  }).sort();
  const protectedHash = packageHash({ ...protectedFields, themeHash, access: accessHashes(true) });
  // Version 1 shipped without a theme hash. Early preview builds also saved
  // version 1 with a theme. Neither format can authorize a new write.
  function matchesProtection(approval: DashboardUpdateApproval) {
    if (approval.version === 2) return approval.protectedHash === protectedHash;
    const legacy = { ...protectedFields, access: accessHashes(false) };
    return approval.version === 1 && (approval.protectedHash === packageHash(legacy)
      || approval.protectedHash === packageHash({ ...legacy, themeHash }));
  }
  return { identity, state, client, dialect, pkg, model, files, workbookFiles, queries, themeHash,
    protectedHash, matchesProtection, hash: dashboardUpdateFingerprint(state, queries) };
}

type Published = Awaited<ReturnType<typeof readPublished>>;

async function compareModels(source: Published, target: Published, signal?: AbortSignal) {
  const problems = new Set<string>();
  let sharedSchemaHash: string | undefined;
  const normalize = (dialect: string) => dialect.toLowerCase().replace(/[\s_-]/g, '');
  if (normalize(source.dialect) !== normalize(target.dialect)) problems.add('Prepare matching SQL dialects before updating this dashboard.');
  if (!isDeepStrictEqual(queryStructure(source.queries), queryStructure(target.queries))) {
    problems.add('Query-local definitions or tile bindings differ. Align them in Omni before updating.');
  }
  if (packageHash(source.workbookFiles) !== packageHash(target.workbookFiles)
    && [source, target].some(row => dashboardWorkbookHasAuthoredDefinitions(row.workbookFiles))) {
    problems.add('Workbook-local definitions differ. Align the workbook in Omni and review again.');
  }
  if (extraViewFiles(source.files, target.files)) {
    try {
      const [left, right] = await Promise.all([readUpdateSchema(source), readUpdateSchema(target)]);
      const references = [source, target].flatMap(row => [row.state, row.pkg.exportPayload, row.pkg.localModels]);
      if (unusedGeneratedViews(left, right, references)) sharedSchemaHash = right?.hash;
    } catch {
      signal?.throwIfAborted();
    }
    if (!sharedSchemaHash) problems.add('Extra destination views could not be verified as unused schema views. Check the published model extensions, view bindings and access rules in Omni.');
  } else if (packageHash(source.files) !== packageHash(target.files)) {
    const refs = dashboardSourceFieldReferences(source.state.queryPresentations);
    const dependencies = planDashboardPackageDependencies({ sourceFiles: source.files, targetFiles: target.files,
      localFiles: source.workbookFiles, topicNames: source.pkg.topicNames, fieldRefs: [...new Set([...source.pkg.fieldRefs, ...refs])] });
    for (const issue of dependencies.issues) problems.add(issue.reference + ' — ' + issue.message);
    for (const file of dependencies.files) if (file.action !== 'reuse') {
      problems.add(file.fileName + ' needs a separate model change. Resolve it before updating the dashboard.');
    }
  }
  return { problems: [...problems], sharedSchemaHash };
}

export async function reviewUpdate(input: DashboardUpdateInput, restore?: DashboardUpdateEntry, signal?: AbortSignal) {
  const boundary = credentials(input, !!restore);
  const instance = savedInstance(input.targetInstanceId, 'destination');
  const [target, source] = await Promise.all([
    readPublished(instance, input.targetIdentifier, true, signal),
    restore ? undefined : readPublished(savedInstance(input.sourceInstanceId, 'source'), input.sourceIdentifier, false, signal),
  ]);
  if (source && (source.identity.connectionId !== input.sourceConnectionId || source.identity.stableDocumentId === target.identity.stableDocumentId
    || source.state.workbookModelId === target.state.workbookModelId)) {
    throw new DashboardUpdateError('Select a distinct source on the reviewed connection.');
  }
  let sharedSchemaHash = restore?.approval.sharedSchemaHash;
  if (restore && (restore.approval.expectedHash !== target.hash || !target.matchesProtection(restore.approval)
    || (sharedSchemaHash && (await readUpdateSchema(target))?.hash !== sharedSchemaHash)
    || restore.draftModelId !== target.state.workbookModelId)) {
    throw new DashboardUpdateError('Production changed after this release. Review intervening edits in Omni before restoring.');
  }
  const sourceState = source?.state ?? readSnapshot(restore!);
  const result = buildDashboardUpdateDiff(sourceState, target.state, { removeKeys: input.removeKeys,
    includeDescription: input.includeDescription,
    sourceQueries: source?.queries ?? restore?.approval.targetQueries, targetQueries: target.queries,
    sourceConnectionId: source?.identity.connectionId ?? target.identity.connectionId, targetConnectionId: target.identity.connectionId });
  const { added, changed, retained, removed } = result.diff;
  if (restore?.approval.version === 1) {
    result.diff.warnings.push('The older review did not record all theme and inherited access details. Verify them in Omni. This restore preserves the current production settings for both.');
  }
  result.diff.tiles = tileChanges(target.state, result.expected, [...added, ...changed, ...retained, ...removed]);
  if (source) {
    const comparison = await compareModels(source, target, signal);
    result.diff.blockers.push(...comparison.problems);
    sharedSchemaHash = comparison.sharedSchemaHash;
  }
  const expectedHash = dashboardUpdateFingerprint(result.expected, target.queries);
  const reversible = !result.diff.blockers.length && target.hash !== expectedHash && (() => {
    const reverse = buildDashboardUpdateDiff(target.state, result.expected, { removeKeys: added,
      includeDescription: input.includeDescription,
      sourceQueries: target.queries, targetQueries: target.queries,
      sourceConnectionId: target.identity.connectionId, targetConnectionId: target.identity.connectionId });
    return !reverse.diff.blockers.length && dashboardUpdateFingerprint(reverse.expected, target.queries) === target.hash;
  })();
  if (result.patches.length && !reversible && !result.diff.blockers.length) {
    result.diff.warnings.push('This change requires manual recovery in Omni. A reverse patch cannot restore every original field.');
  }
  if (restore && expectedHash !== restore.approval.targetHash) {
    result.diff.blockers.push('The reverse patch cannot restore all original content. Review this release in Omni.');
  }
  const preview: DashboardUpdatePreview = {
    ...(input.includeDescription ? { includeDescription: true } : {}),
    id: randomUUID(), source: source?.identity ?? { ...target.identity, name: 'Previous production version' },
    target: target.identity, diff: result.diff, unchanged: !result.diff.blockers.length && target.hash === expectedHash, restoring: !!restore,
  };
  const approval: DashboardUpdateApproval = {
    version: 2, input, reversible, restoreFrom: restore?.receipt.id, credentials: boundary,
    ...(sharedSchemaHash ? { sharedSchemaHash } : {}),
    sourceHash: source ? packageHash([source.identity, source.hash, source.protectedHash, source.state.workbookModelId, source.queries]) : restore!.approval.targetHash,
    targetWorkbookId: target.pkg.workbookModelId!, targetQueries: target.queries, workbookFilesHash: packageHash(target.workbookFiles),
    targetHash: target.hash, protectedHash: target.protectedHash, expectedHash,
    patchHash: packageHash([result.patches, result.diff]),
  };
  const session = instance[VAULT_SESSION_ABORT_SIGNAL]!;
  session.throwIfAborted();
  if (boundary !== credentials(input, !!restore)) throw new DashboardUpdateError('Saved credentials changed. Review again.');
  return { preview, approval, target, patches: result.patches, session };
}
