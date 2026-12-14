/**
 * Catalog id <-> argo/ directory aliases (Batch H catalog
 * reconciliation). Three catalog ids do not match their argo/
 * directory name; the directories are NOT renamed (live ArgoCD
 * Applications and operator muscle memory reference them), so
 * every id -> path resolution goes through resolveArgoDir.
 */
export const ARGO_DIR_BY_ID: Record<string, string> = {
  argocd: 'argo-cd',
  mosquitto: 'ar80-mosquitto',
  seaweedfs: 'seaweedFS',
};

export const CATALOG_ID_BY_ARGO_DIR: Record<string, string> = Object.fromEntries(
  Object.entries(ARGO_DIR_BY_ID).map(([id, dir]) => [dir, id])
);

/** argo/<dir> directory name for a catalog id (identity if unaliased). */
export function resolveArgoDir(appId: string): string {
  return ARGO_DIR_BY_ID[appId] ?? appId;
}

/** Catalog id for an argo/<dir> directory name (identity if unaliased). */
export function catalogIdForArgoDir(dir: string): string {
  return CATALOG_ID_BY_ARGO_DIR[dir] ?? dir;
}
