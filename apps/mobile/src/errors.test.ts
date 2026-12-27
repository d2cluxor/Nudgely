import { describe, expect, it } from 'vitest';
import { ApiError, errorText, toApiError } from './errors';

describe('toApiError', () => {
  it('maps no connection', () => {
    const e = toApiError(0, null);
    expect(e.code).toBe('network');
    expect(e.message).toMatch(/internet/);
  });
  it('maps 401 to a sign-out message', () => {
    expect(toApiError(401, { error: { code: 'unauthorized', message: 'x' } }).code).toBe(
      'unauthorized',
    );
  });
  it('uses the server message for 403 and invalid input', () => {
    expect(
      toApiError(403, { error: { code: 'forbidden', message: 'Only owners can do this.' } })
        .message,
    ).toBe('Only owners can do this.');
    expect(
      toApiError(400, { error: { code: 'invalid', message: 'This code has expired.' } }),
    ).toMatchObject({
      code: 'invalid',
      message: 'This code has expired.',
    });
    expect(toApiError(403, {}).message).toMatch(/permission/);
  });
  it('maps 429 and 5xx to fixed text', () => {
    expect(toApiError(429, { error: { code: 'rate_limited', message: 'slow' } }).message).toBe(
      'Too many tries. Please try again shortly.',
    );
    expect(toApiError(502, 'Bad gateway').code).toBe('server_error');
  });
  it('falls back on the status when the body is not ours', () => {
    expect(toApiError(404, '<html>').code).toBe('not_found');
    expect(toApiError(409, null).code).toBe('conflict');
    expect(toApiError(422, { error: { code: 'weird', message: 'Nope' } })).toMatchObject({
      code: 'invalid',
      message: 'Nope',
    });
  });
  it('errorText', () => {
    expect(errorText(new ApiError(0, 'network', 'm'))).toBe('m');
    expect(errorText(new Error('boom'))).toMatch(/Something went wrong/);
  });
});
