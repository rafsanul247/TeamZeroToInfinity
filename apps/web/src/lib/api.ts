export const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8001';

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

export async function apiFetch<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    cache: 'no-store',
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain YAML/text
  }
  if (!res.ok) {
    const err = new Error(data?.message || `HTTP ${res.status}`);
    (err as any).status = res.status;
    (err as any).code = data?.error;
    (err as any).detail = data?.detail;
    (err as any).payload = data;
    throw err;
  }
  return data as T;
}
