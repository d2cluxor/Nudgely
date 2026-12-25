import { openApiDocument } from '@nudgely/core';

export const dynamic = 'force-dynamic';

/** The API description (no key needed), for Postman, Swagger UI or code generators. */
export function GET() {
  const base = process.env.BETTER_AUTH_URL ?? 'http://localhost:3000';
  return Response.json(openApiDocument(base), {
    headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' },
  });
}
