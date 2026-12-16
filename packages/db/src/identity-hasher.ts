import { identityHmac, type KeyProvider } from '@nudgely/crypto';

/**
 * Hashes contact identities with the workspace's erasure key. The key is derived by KMS
 * (GenerateMac) and cached in process memory for at most 15 minutes (doc 10 §9.2); never stored.
 */
export class IdentityHasher {
  readonly #keys: KeyProvider;
  readonly #cache = new Map<string, { key: Buffer; expiresAt: number }>();

  constructor(
    keys: KeyProvider,
    private readonly ttlMs = 15 * 60_000,
    private readonly now: () => number = Date.now,
  ) {
    if (ttlMs > 15 * 60_000) throw new Error('IdentityHasher: TTL may not exceed 15 minutes');
    this.#keys = keys;
  }

  async hash(workspaceId: string, type: string, normalisedValue: string): Promise<Buffer> {
    return identityHmac(await this.#key(workspaceId), type, normalisedValue);
  }

  async #key(workspaceId: string): Promise<Buffer> {
    const hit = this.#cache.get(workspaceId);
    if (hit && hit.expiresAt > this.now()) return hit.key;
    const key = await this.#keys.erasureKey(workspaceId);
    this.#cache.set(workspaceId, { key, expiresAt: this.now() + this.ttlMs });
    return key;
  }
}
