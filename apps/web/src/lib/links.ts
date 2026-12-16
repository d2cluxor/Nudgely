/** Public address of the click redirect (the ingress app), without a trailing slash. */
export function linkBase(): string {
  return (process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');
}
