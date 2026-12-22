import { isDeepStrictEqual as same } from 'node:util';
import { authoredSnapshot, packageHash, parseDashboardPackageYaml } from './dashboardPackagePlan';
import { readDashboardTopicRelationInventory } from './dashboardTopicRelationInventory';
import type { OmniClient, OmniModelYamlResponse } from './omniClient';

type Files = Record<string, string>;
type Model = { client: OmniClient; pkg: { sharedModelId: string }; model: OmniModelYamlResponse };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v);

// A strict superset is only a candidate. No missing or modified source file
// can take this path, including model, relationships and access definitions.
export function extraViewFiles(source: Files, target: Files) {
  const extra = Object.keys(target).filter(key => !Object.hasOwn(source, key));
  return extra.length && extra.every(key => key.endsWith('.view')) && Object.hasOwn(source, 'model')
    && Object.entries(source).every(([key, value]) => Object.hasOwn(target, key) && target[key] === value)
    ? extra : undefined;
}

function index(snapshot: OmniModelYamlResponse) {
  const { raw, files, checksums } = authoredSnapshot(snapshot);
  if (!record(raw) || !record(raw.viewNames) || !Number.isSafeInteger(raw.version)) return;
  const names = raw.viewNames;
  const inventory = readDashboardTopicRelationInventory(raw);
  if (!inventory.complete || inventory.issues.length || Object.keys(names).length !== Object.keys(files).length
    || !Object.keys(files).every(key => checksums && Object.hasOwn(checksums, key)
      && Object.hasOwn(names, key) && typeof names[key] === 'string')) return;
  return { names, version: raw.version, files };
}

// Read the published extension on this exact shared model. A branch delta,
// partial index or different model version cannot prove absence of overlays.
export async function readUpdateSchema(row: Model) {
  const base = index(row.model);
  if (!base) return;
  const extension = index(await row.client.getModelYaml(row.pkg.sharedModelId,
    { mode: 'extension', fullyResolved: false, includeChecksums: true }));
  if (!extension || extension.version !== base.version || !Object.hasOwn(extension.files, 'model')
    || !Object.keys(extension.files).every(key => extension.names[key] === base.names[key])
    || !Object.keys(base.files).every(key => key.endsWith('.view') || Object.hasOwn(extension.files, key))) return;
  return { base, extension, hash: packageHash([base, extension]) };
}

// Only physical columns and the generated count measure are recognized.
// Explicit grants, custom SQL, filters and unknown keys all stop the exception.
function generatedTable(file: string, name: unknown, yaml: string) {
  const view = parseDashboardPackageYaml(yaml);
  if (!record(view) || !same(Object.keys(view).sort(), ['catalog', 'dimensions', 'measures', 'schema', 'table_name'])) return;
  const { catalog, schema, table_name: table, dimensions, measures } = view;
  if (!identifier(catalog) || !identifier(schema) || !identifier(table)
    || file.toLowerCase() !== (catalog + '.' + schema + '/' + table + '.view').toLowerCase()
    || name !== (catalog + '_' + schema + '__' + table).toLowerCase()
    || !same(measures, { count: { aggregate_type: 'count' } }) || !record(dimensions)
    || !Object.keys(dimensions).length) return;
  for (const [column, field] of Object.entries(dimensions)) {
    if (!identifier(column) || !record(field) || typeof field.sql !== 'string'
      || field.sql.toLowerCase() !== '"' + column.toLowerCase() + '"'
      || !Object.keys(field).every(key => ['sql', 'format', 'primary_key'].includes(key))
      || ('format' in field && field.format !== 'ID') || ('primary_key' in field && field.primary_key !== true)) return;
  }
  return table.toLowerCase();
}

type Evidence = Awaited<ReturnType<typeof readUpdateSchema>>;

export function unusedGeneratedViews(source: Evidence, target: Evidence, references: unknown[]): boolean {
  if (!source || !target || !same(source.extension.files, target.extension.files)
    || !same(source.extension.names, target.extension.names)) return false;
  const extras = extraViewFiles(source.base.files, target.base.files);
  if (!extras || !Object.keys(source.base.files).every(key => source.base.names[key] === target.base.names[key])) return false;
  const names = new Set<string>();
  for (const file of extras) {
    const name = target.base.names[file];
    if (typeof name !== 'string' || Object.hasOwn(target.extension.files, file)) return false;
    const table = generatedTable(file, name, target.base.files[file]);
    if (!table || names.has(table) || names.has(name)) return false;
    names.add(name);
    names.add(table);
  }
  // Look for exact tokens, including quoted table names and Omni field
  // references, in both dashboards, local models and all shared definitions.
  const values = [source.base.files, source.base.names, source.extension.files, ...references];
  for (const value of values) {
    const text = JSON.stringify(value).toLowerCase().replace(/\\[nrt]/g, ' ');
    if (/\{[%{]|\\[ux][\da-f]{2}|\w\.\*|(?:include|exclude|views|schema|table_name)s?\s*:\s*['"]?\*/.test(text)) return false;
    for (const [token] of text.matchAll(/[a-z0-9_]+/g)) if (names.has(token)) return false;
  }
  return true;
}
