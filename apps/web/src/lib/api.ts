import type {
  DocumentDetail,
  DocumentSummary,
  DocumentType,
  ReviewRequest,
  VersionDetail,
} from '@lomi/contracts';

const BASE = '/api';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body?.message ?? res.statusText);
  return body as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  listDocuments: () => call<DocumentSummary[]>('/documents'),
  getDocument: (id: string) => call<DocumentDetail>(`/documents/${encodeURIComponent(id)}`),
  getVersion: (id: string, n: number) =>
    call<VersionDetail>(`/documents/${encodeURIComponent(id)}/versions/${n}`),
  createDocument: (type: DocumentType, file: File, title?: string) => {
    const form = new FormData();
    form.set('type', type);
    if (title) form.set('title', title);
    form.set('file', file);
    return call<DocumentDetail>('/documents', { method: 'POST', body: form });
  },
  addVersion: (id: string, file: File) => {
    const form = new FormData();
    form.set('file', file);
    return call<DocumentDetail>(`/documents/${encodeURIComponent(id)}/versions`, {
      method: 'POST',
      body: form,
    });
  },
  retry: (id: string) =>
    call<DocumentDetail>(`/documents/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  review: (valueId: string, body: ReviewRequest) =>
    call<unknown>(`/values/${encodeURIComponent(valueId)}/review`, json(body)),
  fileUrl: (id: string, n: number) =>
    `${BASE}/documents/${encodeURIComponent(id)}/versions/${n}/file`,
  attemptsUrl: (id: string, n: number) =>
    `${BASE}/documents/${encodeURIComponent(id)}/versions/${n}/attempts`,
};

export const IN_FLIGHT = new Set(['queued', 'extracting']);
