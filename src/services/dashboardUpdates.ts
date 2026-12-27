import type { DashboardUpdateInput, DashboardUpdatePreview, DashboardUpdateReceipt, DashboardUpdateTarget } from '../../shared/dashboardUpdate';
import { apiFetch } from './opsConsole';

function request<T>(action: string, input: object, signal?: AbortSignal) {
  return apiFetch<T>(`/api/migration-jobs/dashboard-updates/${action}`, { method: 'POST', body: JSON.stringify(input), signal });
}

export const dashboardUpdates = {
  targets: (instanceId: string, signal?: AbortSignal) =>
    request<DashboardUpdateTarget[]>('targets', { instanceId }, signal),
  preview: (input: DashboardUpdateInput, signal?: AbortSignal) =>
    request<DashboardUpdatePreview>('preview', input, signal),
  prepare: (id: string, approvedRemovals: string[], approvedSqlKeys?: string[]) =>
    request<DashboardUpdateReceipt>('prepare', { id, confirmDraft: true, approvedRemovals, approvedSqlKeys }),
  publish: (id: string, draftIdentifier: string) =>
    request<DashboardUpdateReceipt>('publish', { id, draftIdentifier, confirmExclusiveEditing: true }),
  verify: (id: string) => request<DashboardUpdateReceipt>('verify', { id }),
  history: (signal?: AbortSignal) => request<DashboardUpdateReceipt[]>('history', {}, signal),
  close: (id: string, legacy = false) =>
    request<DashboardUpdateReceipt>('close', { id, confirmNoDraft: true, ...(legacy ? { confirmLegacyReview: true } : {}) }),
  restore: (id: string) => request<DashboardUpdatePreview>('restore', { id }),
};
