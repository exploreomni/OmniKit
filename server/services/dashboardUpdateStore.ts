import { gzipSync, gunzipSync } from 'node:zlib';
import type { DashboardUpdateInput, DashboardUpdateReceipt } from '../../shared/dashboardUpdate';
import type { DashboardQueryBindings } from './dashboardUpdateDiff';
import { dashboardUpdateMode } from './dashboardMigrationFeatureFlags';
import { readDashboardUpdates, saveDashboardUpdates } from './nativeVault';

export class DashboardUpdateError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export interface DashboardUpdateApproval {
  // Version 2 pins both the destination theme and inherited grant folders.
  version: 1 | 2;
  reversible: boolean;
  input: DashboardUpdateInput;
  restoreFrom?: string;
  credentials: string;
  sourceHash: string;
  targetHash: string;
  targetWorkbookId: string;
  targetQueries: DashboardQueryBindings;
  workbookFilesHash: string;
  expectedHash: string;
  protectedHash: string;
  sharedSchemaHash?: string;
  patchHash: string;
}

export interface DashboardUpdateEntry {
  approval: DashboardUpdateApproval;
  receipt: DashboardUpdateReceipt;
  snapshot?: string;
  createdAt: number;
  dispatch?: 'create' | 'publish' | 'patch';
  patchIndex?: number;
  draftModelId?: string;
  draftHash?: string;
  publishAttempted?: boolean;
  publicationMismatch?: boolean;
}

const RETENTION = 30 * 24 * 60 * 60 * 1000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const terminal = (entry: DashboardUpdateEntry) => ['verified', 'closed', 'conflict'].includes(entry.receipt.status);
const expired = (entry: DashboardUpdateEntry) => terminal(entry) && Date.now() - entry.receipt.updatedAt > RETENTION;

export function snapshotContent(state: Record<string, unknown>): string {
  // Only the fields required to construct a reverse content patch enter the encrypted vault.
  const fields = ['name', 'description', 'modelId', 'workbookModelId', 'queryPresentations', 'containers', 'settings', 'controls', 'abilities'];
  const bytes = Buffer.from(JSON.stringify(Object.fromEntries(fields.filter(key => Object.hasOwn(state, key)).map(key => [key, state[key]]))));
  if (bytes.length > MAX_STATE_BYTES) throw new DashboardUpdateError('The dashboard exceeds the safe restore size. No draft was created.');
  return gzipSync(bytes).toString('base64');
}

export function readSnapshot(entry: DashboardUpdateEntry): Record<string, unknown> {
  if (!entry.snapshot || entry.receipt.status !== 'verified' || expired(entry)) {
    throw new DashboardUpdateError('This release has no available verified restore point.');
  }
  return JSON.parse(gunzipSync(Buffer.from(entry.snapshot, 'base64'), { maxOutputLength: MAX_STATE_BYTES }).toString());
}

export function entries() {
  const rows = readDashboardUpdates();
  if (rows.some(row => ![1, 2].includes(row?.approval?.version) || !row.receipt?.id || !(row.receipt.target?.stableDocumentId || row.receipt.target?.documentId))) {
    throw new DashboardUpdateError('Dashboard history needs reconciliation before another update.');
  }
  const current = rows.filter(row => !expired(row));
  if (current.length !== rows.length) saveDashboardUpdates(current);
  return current;
}

export function hasOpenDashboardUpdate(instanceId?: string) {
  return entries().some(row => !terminal(row) && (!instanceId || row.receipt.targetInstanceId === instanceId));
}

export function findUpdate(id: string) {
  return entries().find(row => row.receipt.id === id);
}

export function publicReceipt(entry: DashboardUpdateEntry): DashboardUpdateReceipt {
  const receipt = entry.receipt;
  const mode = receipt.target.stableDocumentId ? dashboardUpdateMode() : 'off';
  const interrupted = ['publishing', 'preparing'].includes(receipt.status);
  const legacy = entry.approval.version === 1 && !terminal(entry);
  return {
    ...receipt,
    ...(interrupted ? { status: 'unknown' as const, message: 'A write started. Verify the existing dashboard before taking further action.' } : {}),
    ...(legacy ? { requiresReconciliation: true, status: 'unverified' as const,
      message: receipt.status === 'unverified' ? receipt.message
        : 'This review predates the current theme and access checks. Resolve any draft in Omni and close this review before starting a new one.' } : {}),
    canRestore: mode !== 'off' && entry.approval.reversible && receipt.status === 'verified' && !!entry.snapshot && !expired(entry),
    canPublish: !legacy && mode === 'publish' && receipt.status === 'draft' && !entry.publishAttempted && !!entry.draftHash,
  };
}

// Synchronous read/modify/persist under the vault's atomic encrypted writer. The
// open record doubles as a reservation across requests and application restarts.
export function saveUpdate(entry: DashboardUpdateEntry) {
  const others = entries().filter(row => row.receipt.id !== entry.receipt.id);
  if (others.some(row => !terminal(row) && (row.receipt.target.stableDocumentId && row.receipt.target.stableDocumentId === entry.receipt.target.stableDocumentId
    || row.receipt.target.url === entry.receipt.target.url))) {
    throw new DashboardUpdateError('An update is already open for this dashboard. Verify it in History first.');
  }
  entry.receipt.updatedAt = Date.now();
  if (['closed', 'conflict'].includes(entry.receipt.status)) delete entry.snapshot;
  const rows = [entry, ...others];
  // Leave headroom for in-flight receipts. Never evict unresolved evidence.
  const limit = MAX_JOURNAL_BYTES - (entry.receipt.status === 'preparing' && !entry.dispatch ? 256 * 1024 : 0);
  if (Buffer.byteLength(JSON.stringify(rows)) > limit) {
    throw new DashboardUpdateError('Dashboard recovery storage is full. Reconcile pending updates before continuing.');
  }
  saveDashboardUpdates(rows);
  return publicReceipt(entry);
}
