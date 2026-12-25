export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export function errorText(error: unknown) {
  return error instanceof Error && /[\u3400-\u9fff]/.test(error.message)
    ? error.message : '暂时无法连接 Z，请稍后再试。';
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (!path.startsWith('/api/auth/') && (response.status === 401 || response.status === 403)) {
      window.dispatchEvent(new Event('z:reauth'));
    }
    throw new ApiError(response.status, body?.error ?? '请求失败，请重试。', body?.code);
  }
  return response.json();
}

function send<T>(method: string, path: string, data?: unknown) {
  return api<T>(path, data === undefined ? { method } : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
}

export function post<T>(path: string, data?: unknown) { return send<T>('POST', path, data); }
export function patch<T>(path: string, data: unknown) { return send<T>('PATCH', path, data); }
