import type { ProviderInfo } from '../types/generated/ProviderInfo';

let providerListPromise: Promise<ProviderInfo[]> | null = null;
const defaultProviderByMesh = new Map<number, Promise<string>>();
const defaultReviewerProviderByMesh = new Map<number, Promise<string>>();

export function getProviderListPromise(): Promise<ProviderInfo[]> | null {
  return providerListPromise;
}

export function setProviderListPromise(promise: Promise<ProviderInfo[]> | null): void {
  providerListPromise = promise;
}

export function getDefaultProviderPromise(meshId: number): Promise<string> | undefined {
  return defaultProviderByMesh.get(meshId);
}

export function setDefaultProviderPromise(meshId: number, promise: Promise<string>): void {
  defaultProviderByMesh.set(meshId, promise);
}

export function deleteDefaultProviderPromise(meshId: number): void {
  defaultProviderByMesh.delete(meshId);
}

export function getDefaultReviewerProviderPromise(meshId: number): Promise<string> | undefined {
  return defaultReviewerProviderByMesh.get(meshId);
}

export function setDefaultReviewerProviderPromise(meshId: number, promise: Promise<string>): void {
  defaultReviewerProviderByMesh.set(meshId, promise);
}

export function deleteDefaultReviewerProviderPromise(meshId: number): void {
  defaultReviewerProviderByMesh.delete(meshId);
}

/** Evict every mesh's cached default (e.g. after the app-wide default or
 *  a provider account changes, which can shift resolution for all meshes). */
export function clearDefaultProviderPromises(): void {
  defaultProviderByMesh.clear();
  defaultReviewerProviderByMesh.clear();
}

export function resetProviderCachesForTests(): void {
  providerListPromise = null;
  defaultProviderByMesh.clear();
  defaultReviewerProviderByMesh.clear();
}
