/** Maps API failures to plain messages. Pure, unit tested. */

export type ApiErrorCode =
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid'
  | 'rate_limited'
  | 'conflict'
  | 'server_error';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const CODES: readonly ApiErrorCode[] = [
  'unauthorized',
  'forbidden',
  'not_found',
  'invalid',
  'rate_limited',
  'conflict',
  'server_error',
];

function codeForStatus(status: number): ApiErrorCode {
  if (status === 0) return 'network';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) return 'invalid';
  return 'server_error';
}

/** Reads `{ error: { code, message } }` if the body has it. */
function readBody(body: unknown): { code?: ApiErrorCode; message?: string } {
  if (!body || typeof body !== 'object') return {};
  const e = (body as { error?: unknown }).error;
  if (!e || typeof e !== 'object') return {};
  const { code, message } = e as { code?: unknown; message?: unknown };
  return {
    code:
      typeof code === 'string' && (CODES as string[]).includes(code)
        ? (code as ApiErrorCode)
        : undefined,
    message:
      typeof message === 'string' && message.trim() ? message.trim().slice(0, 300) : undefined,
  };
}

/** Builds the error shown to the user for an HTTP status (0 = no connection) and response body. */
export function toApiError(status: number, body: unknown): ApiError {
  const parsed = readBody(body);
  const code = status === 0 ? 'network' : (parsed.code ?? codeForStatus(status));
  switch (code) {
    case 'network':
      return new ApiError(0, code, "Can't reach the server. Check your internet and try again.");
    case 'unauthorized':
      return new ApiError(status, code, 'This phone was signed out. Please link it again.');
    case 'rate_limited':
      return new ApiError(status, code, 'Too many tries. Please try again shortly.');
    case 'server_error':
      return new ApiError(status, code, 'Something went wrong on our side. Please try again.');
    case 'forbidden':
      return new ApiError(status, code, parsed.message ?? "You don't have permission to do this.");
    case 'not_found':
      return new ApiError(status, code, parsed.message ?? 'Not found. It may have been removed.');
    case 'conflict':
      return new ApiError(
        status,
        code,
        parsed.message ?? 'This was changed by someone else. Please refresh.',
      );
    case 'invalid':
      return new ApiError(
        status,
        code,
        parsed.message ?? 'Please check the details and try again.',
      );
  }
}

/** Any thrown value → a message for the screen. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return 'Something went wrong. Please try again.';
}
