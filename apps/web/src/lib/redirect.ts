/** Only same-site relative paths may be used as post-login redirects (no open redirect). */
export function safeNext(value: string | string[] | undefined, fallback = '/workspaces'): string {
  const v = Array.isArray(value) ? value[0] : value;
  return v && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v : fallback;
}
