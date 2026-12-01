import "server-only";
import type { ManagedModelDTO } from "./managed-contract";
import type { ManagedAiProvenanceV1 } from "./managed-provenance";

export interface ManagedCatalogSnapshot {
  revision: string;
  models: ManagedModelDTO[];
}

export const MANAGED_CATALOG_CACHE_TTL_MS = 30_000;
export const MANAGED_BINDING_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

interface CacheEntry<T> {
  userId: string;
  value: T;
  expiresAt: number;
}

const CATALOG_STORE_KEY = Symbol.for("vocatrya.managedCatalogCache.v1");
const BINDING_STORE_KEY = Symbol.for("vocatrya.managedBindingCache.v1");

function storeFor<T>(key: symbol): Map<string, CacheEntry<T>> {
  const scope = globalThis as unknown as Record<symbol, Map<string, CacheEntry<T>> | undefined>;
  let map = scope[key];
  if (!map) {
    map = new Map();
    scope[key] = map;
  }
  return map;
}

function pruneAndSet<T>(map: Map<string, CacheEntry<T>>, key: string, entry: CacheEntry<T>, now: number) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of map.entries()) {
      if (v.expiresAt <= now) map.delete(k);
    }
    if (map.size >= MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.delete(key);
  map.set(key, entry);
}

function endpointKey(): string {
  const prod = process.env.NODE_ENV === "production";
  const dev = !prod ? process.env.VOCATRYA_DEV_HOSTED_ENDPOINT : "";
  const configured = process.env.VOCATRYA_HOSTED_ENDPOINT ?? "";
  return `${prod ? "prod" : "dev"}|${dev ?? ""}|${configured}`;
}

function bindingKey(input: {
  userId: string;
  connectionId: string;
  model: string;
  business: string;
  resourceKey: string;
}): string {
  return [
    endpointKey(),
    input.userId,
    input.connectionId,
    input.business,
    input.resourceKey,
    input.model.trim(),
  ].join("\0");
}

function catalogKey(userId: string): string {
  return `${endpointKey()}\0${userId}`;
}

export function getCachedManagedCatalog(
  userId: string,
  now: number = Date.now(),
): ManagedCatalogSnapshot | null {
  const map = storeFor<ManagedCatalogSnapshot>(CATALOG_STORE_KEY);
  const key = catalogKey(userId);
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

export function setCachedManagedCatalog(
  userId: string,
  catalog: ManagedCatalogSnapshot,
  now: number = Date.now(),
): void {
  const map = storeFor<ManagedCatalogSnapshot>(CATALOG_STORE_KEY);
  pruneAndSet(
    map,
    catalogKey(userId),
    { userId, value: catalog, expiresAt: now + MANAGED_CATALOG_CACHE_TTL_MS },
    now,
  );
}

export function getCachedManagedBinding(
  input: {
    userId: string;
    connectionId: string;
    model: string;
    business: string;
    resourceKey: string;
  },
  now: number = Date.now(),
): ManagedAiProvenanceV1 | null {
  const map = storeFor<ManagedAiProvenanceV1>(BINDING_STORE_KEY);
  const key = bindingKey(input);
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

export function setCachedManagedBinding(
  input: {
    userId: string;
    connectionId: string;
    model: string;
    business: string;
    resourceKey: string;
  },
  provenance: ManagedAiProvenanceV1,
  now: number = Date.now(),
): void {
  const map = storeFor<ManagedAiProvenanceV1>(BINDING_STORE_KEY);
  pruneAndSet(
    map,
    bindingKey(input),
    {
      userId: input.userId,
      value: provenance,
      expiresAt: now + MANAGED_BINDING_CACHE_TTL_MS,
    },
    now,
  );
}

export function invalidateManagedPreflightCacheForUser(userId: string): void {
  for (const map of [
    storeFor<ManagedCatalogSnapshot>(CATALOG_STORE_KEY),
    storeFor<ManagedAiProvenanceV1>(BINDING_STORE_KEY),
  ]) {
    for (const [k, v] of map.entries()) {
      if (v.userId === userId) map.delete(k);
    }
  }
}

export function clearManagedPreflightCache(): void {
  storeFor<ManagedCatalogSnapshot>(CATALOG_STORE_KEY).clear();
  storeFor<ManagedAiProvenanceV1>(BINDING_STORE_KEY).clear();
}
