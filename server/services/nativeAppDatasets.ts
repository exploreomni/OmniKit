import { z } from 'zod';
import { readDashboardTopicRelationInventory } from './dashboardTopicRelationInventory';
import { type AppRead, record, requireState } from './nativeAppQueryModels';
import { inventoryMigrationTopics, isModelYamlMapping, topicMigrationSnapshotHash } from './topicMigrationPlanner';

const name = z.string().max(256).regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const emptyList = z.tuple([]).optional();
const emptyMap = z.strictObject({}).optional();
const resourceKeys = new Set(['fileUploadId', 'foreignModelId', 'miniUuid', 'modelId', 'model_extension_id',
  'modelExtensionId', 'queryModelId', 'workbookModelId', 'sourceQueryPresentationKey']);

function portableDisplay(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every(item => portableDisplay(item, depth + 1));
  return !record(value) || Object.entries(value).every(([key, item]) =>
    item == null || (!resourceKeys.has(key) && portableDisplay(item, depth + 1)));
}

const display = z.custom(value => record(value) && portableDisplay(value)).nullish();

// Only a shared topic's default dataset is portable. Do not infer semantics for
// new query parameters or dependency types, or drop them to make a copy fit.
const dataset = z.strictObject({
  type: z.literal('dataset'), topicName: name, editingModelObjectName: name,
  editingModelObjectNameChange: z.null().optional(), isSql: z.literal(false).optional(),
  sourceQueryPresentationKey: z.null().optional(), fileUploadId: z.null().optional(),
  foreignModelId: z.null().optional(), miniUuid: z.null().optional(),
  name: z.string().nullish(), description: z.string().nullish(), subTitle: z.string().nullish(),
  automaticVis: z.boolean().nullish(), filterOrder: emptyList, prefersChart: z.boolean().nullish(),
  aiConfig: display, resultConfig: display, visConfig: display,
  query: z.strictObject({
    table: name, fields: z.tuple([]), filters: emptyMap, controls: emptyList,
    calculations: emptyList, pivots: emptyList, sorts: emptyList, fill_fields: emptyList,
    column_totals: emptyMap, row_totals: emptyMap, custom_summary_types: emptyMap, join_via_map: emptyMap,
    userEditedSQL: z.literal('').optional(), dbtMode: z.literal(false).optional(),
    default_group_by: z.boolean().optional(), rewriteSql: z.boolean().optional(),
    dimensionIndex: z.literal(0).optional(), column_limit: z.int().positive().optional(),
    limit: z.int().positive().optional(), version: z.int().positive().optional(),
  }),
});

export function datasetBinding(tab: unknown) {
  const result = dataset.safeParse(tab);
  requireState(result.success && result.data.topicName === result.data.editingModelObjectName,
    'Only default dataset tabs with one explicit shared topic and base view can be copied.');
  return { topic: result.data.topicName, table: result.data.query.table };
}

// Follow only the local schema references along the document create path.
export function requireDatasetCreate(spec: unknown) {
  const message = 'The destination document create API does not advertise dataset tabs.';
  requireState(record(spec) && record(spec.paths), message);
  let node: unknown = spec.paths['/api/v2/documents'] ?? spec.paths['/v2/documents'];
  for (const key of ['post', 'requestBody', 'content', 'application/json', 'schema',
    'properties', 'queryPresentations', 'properties', 'data', 'additionalProperties', 'properties', 'type', 'enum']) {
    requireState(record(node) && Object.hasOwn(node, key), message);
    node = node[key];
    if (record(node) && '$ref' in node) {
      const ref = typeof node.$ref === 'string' && /^#\/components\/schemas\/([\w.-]+)$/.exec(node.$ref);
      requireState(ref && record(spec.components) && record(spec.components.schemas)
        && Object.hasOwn(spec.components.schemas, ref[1]), message);
      node = spec.components.schemas[ref[1]];
    }
  }
  requireState(Array.isArray(node) && node.includes('dataset'), message);
}

export async function inspectDatasetModel(
  read: AppRead, model: Record<string, unknown>, bindings: ReturnType<typeof datasetBinding>[], side: 'source' | 'destination',
) {
  requireState(model.modelKind === 'SHARED' || model.modelKind === 'SHARED_EXTENSION',
    'Dataset tabs require a shared ' + side + ' model.');
  const raw = await read('/api/v1/models/' + model.id + '/yaml?mode=combined&fullyResolved=true&includeChecksums=true',
    'Read ' + side + ' dataset topics and base views');
  const message = 'Could not verify the ' + side + ' dataset topic and base view. Check the exact names and model access.';
  requireState(record(raw) && record(raw.files) && record(raw.viewNames) && record(raw.checksums), message);
  const { files, viewNames, checksums } = raw;
  const views = readDashboardTopicRelationInventory(raw);
  requireState(views.complete, message);
  const selected: Record<string, string> = {};
  const verified = new Map<string, string>();
  const revisions: Record<string, string> = {};
  for (const { topic, table } of bindings) {
    if (verified.has(topic)) {
      requireState(verified.get(topic) === table, message);
      continue;
    }
    // Groups and display labels are not topic identifiers.
    const matches = Object.keys(files).filter(file => file.split('/').pop()?.toLowerCase() === topic.toLowerCase() + '.topic');
    const path = matches[0];
    requireState(matches.length === 1 && path.split('/').pop() === topic + '.topic'
      && typeof files[path] === 'string' && inventoryMigrationTopics({ [path]: files[path] })[0]?.baseView === table, message);
    const key = table.toLowerCase();
    const view = views.fileNames[key]?.[0];
    requireState(Object.hasOwn(views.fingerprints, key) && view?.endsWith('.view') && viewNames[view] === table
      && typeof files[view] === 'string' && (Object.hasOwn(selected, view) || isModelYamlMapping(files[view])), message);
    for (const file of [path, view]) {
      const yaml = files[file], revision = checksums[file];
      requireState(typeof yaml === 'string' && yaml.trim() && typeof revision === 'string' && revision, message);
      selected[file] = yaml;
      revisions[file] = revision;
    }
    verified.set(topic, table);
  }
  return { modelKind: model.modelKind, connectionId: model.connectionId, revisions, hash: topicMigrationSnapshotHash(selected) };
}
