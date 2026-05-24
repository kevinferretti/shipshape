import { RunComparison, RunDetail, RunSummary } from './types';

const apiBaseUrl = (import.meta.env.VITE_AUDIT_API_URL ?? 'http://localhost:4178').replace(/\/$/, '');

export async function fetchRuns(): Promise<RunSummary[]> {
  const data = await request<{ runs: RunSummary[] }>('/runs');
  return data.runs;
}

export function fetchRun(runId: string): Promise<RunDetail> {
  return request<RunDetail>(`/runs/${encodeURIComponent(runId)}`);
}

export function fetchComparison(baseline: string, candidate: string): Promise<RunComparison> {
  const params = new URLSearchParams({ baseline, candidate });
  return request<RunComparison>(`/compare?${params.toString()}`);
}

async function request<T>(pathname: string): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${pathname}`);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(body || `Audit API returned HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}
