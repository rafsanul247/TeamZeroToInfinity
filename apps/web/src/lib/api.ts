import {
  ActionRequest,
  ActionResponse,
  ActionResponseSchema,
  AdaptersConfig,
  AgentControl,
  AgentControlSchema,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalResponseSchema,
  AttributionRequest,
  AttributionResponse,
  AttributionResponseSchema,
  CalibrationResponse,
  CalibrationResponseSchema,
  ClosureRequest,
  ClosureResponse,
  ClosureResponseSchema,
  CreatePlanRequest,
  CreatePlanResponse,
  CreatePlanResponseSchema,
  ExplainRequest,
  ExplainResponse,
  ExplainResponseSchema,
  GetAdaptersResponse,
  GetAdaptersResponseSchema,
  IncidentDetailResponse,
  IncidentDetailResponseSchema,
  IncidentsListResponse,
  IncidentsListResponseSchema,
  MetaObservabilityResponse,
  MetaObservabilityResponseSchema,
  PatchIncidentRequest,
  PatchIncidentResponse,
  PatchIncidentResponseSchema,
  PirResponse,
  PirResponseSchema,
  PutAdaptersRequest,
  PutAdaptersResponse,
  PutAdaptersResponseSchema,
  ReadyzResponse,
  ReadyzResponseSchema,
  ReopenRequest,
  ReopenResponse,
  ReopenResponseSchema,
  ReplayRequest,
  ReplayResponse,
  ReplayResponseSchema,
  ServicesResponse,
  ServicesResponseSchema,
  SloResponse,
  SloResponseSchema,
  UpdateSloRequest,
  UpdateSloResponse,
  UpdateSloResponseSchema,
  VerificationRequest,
  VerificationResponse,
  VerificationResponseSchema,
} from '@cha-bagan/contracts';
import { z } from 'zod';

export const CONFIGURED_API_URL = process.env.NEXT_PUBLIC_API_URL || '';
export const API_CANDIDATES = Array.from(
  new Set([
    ...(CONFIGURED_API_URL ? [CONFIGURED_API_URL] : []),
    'http://localhost:8080',
    'http://localhost:8001',
    'http://localhost:8002',
  ])
);
export const API_BASE = CONFIGURED_API_URL || 'http://localhost:8001';
export const API_INSTANCE_URLS = [
  { id: 'api-1', url: process.env.NEXT_PUBLIC_API1_URL || 'http://localhost:8001' },
  { id: 'api-2', url: process.env.NEXT_PUBLIC_API2_URL || 'http://localhost:8002' },
] as const;

export class ApiClientError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly detail?: string
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export function formatBst(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return (
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Dhaka',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(d) + ' BST (+06)'
    );
  } catch {
    return String(iso);
  }
}

interface ErrorPayload {
  error?: string;
  message?: string;
  detail?: string;
}

export interface ApiCallResult<T> {
  data: T;
  servedBy: string | null;
}

let lastServedByInstance: string | null = null;
let activeApiBase: string | null = CONFIGURED_API_URL || null;

export function getLastServedBy(): string | null {
  return lastServedByInstance;
}

export function getActiveApiBase(): string {
  return activeApiBase ?? API_BASE;
}

async function resolveWorkingApiBase(): Promise<string> {
  if (activeApiBase) return activeApiBase;
  for (const candidate of API_CANDIDATES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 900);
      const res = await fetch(`${candidate}/healthz`, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (res.ok) {
        activeApiBase = candidate;
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return API_BASE;
}

async function fetchWithFailover(path: string, init?: RequestInit, explicitBase?: string): Promise<Response> {
  if (explicitBase) {
    return fetch(`${explicitBase}${path}`, init);
  }
  const primary = await resolveWorkingApiBase();
  try {
    return await fetch(`${primary}${path}`, init);
  } catch (firstErr) {
    // Network error (e.g. LB or api-1 went down): invalidate and try remaining candidates
    activeApiBase = null;
    for (const candidate of API_CANDIDATES) {
      if (candidate === primary) continue;
      try {
        const res = await fetch(`${candidate}${path}`, init);
        activeApiBase = candidate;
        return res;
      } catch {
        // continue
      }
    }
    throw firstErr;
  }
}

async function requestJson<T>(
  path: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  init?: RequestInit,
  explicitBase?: string
): Promise<T> {
  const res = await fetchWithFailover(
    path,
    {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
      cache: 'no-store',
    },
    explicitBase
  );
  const servedBy = res.headers.get('x-served-by');
  if (servedBy) {
    lastServedByInstance = servedBy;
  }

  const text = await res.text();
  let parsedJson: unknown = text;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch {
    // non-json
  }

  if (!res.ok) {
    const errObj = (typeof parsedJson === 'object' && parsedJson !== null ? parsedJson : {}) as ErrorPayload;
    throw new ApiClientError(
      errObj.message ?? `HTTP ${res.status}`,
      res.status,
      errObj.error,
      errObj.detail
    );
  }

  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    return parsedJson as T;
  }
  return validated.data;
}

async function requestText(path: string, explicitBase?: string): Promise<string> {
  const res = await fetchWithFailover(path, { cache: 'no-store' }, explicitBase);
  if (!res.ok) {
    throw new ApiClientError(`HTTP ${res.status}`, res.status);
  }
  return res.text();
}

export const api = {
  getServices: (): Promise<ServicesResponse> =>
    requestJson('/api/services', ServicesResponseSchema),

  getIncidents: (): Promise<IncidentsListResponse> =>
    requestJson('/api/incidents', IncidentsListResponseSchema),

  getIncidentDetail: (id: string, historyLimit = 100): Promise<IncidentDetailResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}?historyLimit=${historyLimit}`, IncidentDetailResponseSchema),

  getSlo: (): Promise<SloResponse> =>
    requestJson('/api/slo', SloResponseSchema),

  updateSlo: (serviceId: string, body: UpdateSloRequest): Promise<UpdateSloResponse> =>
    requestJson(`/api/slo/${encodeURIComponent(serviceId)}`, UpdateSloResponseSchema, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  getAdapters: (): Promise<GetAdaptersResponse> =>
    requestJson('/api/adapters', GetAdaptersResponseSchema),

  swapAdapters: (body: PutAdaptersRequest): Promise<PutAdaptersResponse> =>
    requestJson('/api/adapters', PutAdaptersResponseSchema, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  getAgentControl: (): Promise<AgentControl> =>
    requestJson('/api/agent/control', AgentControlSchema),

  updateAgentControl: (body: Partial<AgentControl>): Promise<AgentControl> =>
    requestJson('/api/agent/control', AgentControlSchema, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  getMetaObservability: (): Promise<MetaObservabilityResponse> =>
    requestJson('/api/meta/observability', MetaObservabilityResponseSchema),

  getCalibration: (): Promise<CalibrationResponse> =>
    requestJson('/api/calibration', CalibrationResponseSchema),

  replayScenario: (body: ReplayRequest): Promise<ReplayResponse> =>
    requestJson('/api/runs/replay', ReplayResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  patchIncident: (id: string, body: PatchIncidentRequest): Promise<PatchIncidentResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}`, PatchIncidentResponseSchema, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  submitAttribution: (id: string, body: AttributionRequest): Promise<AttributionResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/attribution`, AttributionResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  createPlan: (id: string, body: CreatePlanRequest): Promise<CreatePlanResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/plans`, CreatePlanResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  submitApproval: (id: string, body: ApprovalRequest): Promise<ApprovalResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/approvals`, ApprovalResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  executeAction: (id: string, body: ActionRequest): Promise<ActionResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/actions`, ActionResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  submitVerification: (id: string, body: VerificationRequest): Promise<VerificationResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/verification`, VerificationResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  closeIncident: (id: string, body: ClosureRequest): Promise<ClosureResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/closure`, ClosureResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  reopenIncident: (id: string, body: ReopenRequest): Promise<ReopenResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/reopen`, ReopenResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  generatePir: (id: string): Promise<PirResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/pir`, PirResponseSchema, {
      method: 'POST',
    }),

  explainElement: (id: string, body: ExplainRequest): Promise<ExplainResponse> =>
    requestJson(`/api/incidents/${encodeURIComponent(id)}/explain`, ExplainResponseSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  exportSloYaml: (kind: 'openslo' | 'prometheus-rules', serviceId: string): Promise<string> =>
    requestText(`/api/exports/${kind}/${encodeURIComponent(serviceId)}`),

  probeInstanceReady: async (baseUrl: string): Promise<{ up: boolean; data?: ReadyzResponse }> => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`${baseUrl}/readyz`, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timer);
      const json = (await res.json()) as unknown;
      const parsed = ReadyzResponseSchema.safeParse(json);
      return { up: res.ok, ...(parsed.success ? { data: parsed.data } : {}) };
    } catch {
      return { up: false };
    }
  },
};

export type { AdaptersConfig };
