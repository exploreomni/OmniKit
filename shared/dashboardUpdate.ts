/** A promotion can never be interpreted as a copy intent, including after a restart. */
export interface DashboardUpdateInput {
  sourceInstanceId: string;
  sourceConnectionId: string;
  sourceIdentifier: string;
  targetInstanceId: string;
  targetIdentifier: string;
  removeKeys: string[];
  includeDescription?: boolean;
}

export interface DashboardUpdateTarget {
  identifier: string;
  name: string;
  folder: string;
  connectionId: string;
  url: string;
  /** Stable across releases. The workbook UUID identifies only one version. */
  stableDocumentId?: string;
  /** Only present on older saved receipts. */
  documentId?: string;
  modelId?: string;
}

export interface DashboardUpdateDiff {
  /** Existing SQL tiles requiring explicit approval before drafting. SQL text stays out of receipts. */
  sqlKeys?: string[];
  tiles?: Array<{ key: string; before?: string; after?: string; changes: string[] }>;
  added: string[];
  changed: string[];
  retained: string[];
  removed: string[];
  sections: string[];
  warnings: string[];
  blockers: string[];
}

export interface DashboardUpdatePreview {
  id: string;
  includeDescription?: boolean;
  source: DashboardUpdateTarget;
  target: DashboardUpdateTarget;
  diff: DashboardUpdateDiff;
  unchanged: boolean;
  restoring?: boolean;
}

export interface DashboardUpdateReceipt extends DashboardUpdatePreview {
  status: 'preparing' | 'draft' | 'publishing' | 'verified' | 'unverified' | 'unknown' | 'conflict' | 'closed';
  message: string;
  draftIdentifier?: string;
  updatedAt: number;
  canRestore: boolean;
  canPublish: boolean;
  requiresReconciliation?: boolean;
  sourceInstanceId: string;
  targetInstanceId: string;
}
