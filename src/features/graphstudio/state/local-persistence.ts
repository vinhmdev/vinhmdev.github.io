/**
 * Tier 1 LocalStorage Persistence, 500ms Auto-Save & JSON File I/O [FR-5.1, FR-5.2, AC-05].
 *
 * Synchronizes active session state to `graphstudio_state_v2` in `localStorage`.
 */
import type { GraphStateV2 } from '../types/state';

export const STORAGE_KEY_V2 = 'graphstudio_state_v2';
export const MANUAL_SAVE_STORAGE_KEY_V2 = 'graphstudio_manual_save_v2';
export const MANUAL_SAVE_MIGRATED_KEY_V2 = 'graphstudio_manual_migrated_v2';

let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;

function writeSnapshot(key: string, state: GraphStateV2): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const serialized = JSON.stringify(state);
    localStorage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

function readSnapshot(key: string): GraphStateV2 | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GraphStateV2>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.expressions)) {
      return null;
    }
    return parsed as GraphStateV2;
  } catch {
    return null;
  }
}

function removeSnapshot(key: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function saveStateToLocalStorage(state: GraphStateV2): boolean {
  return writeSnapshot(STORAGE_KEY_V2, state);
}

export function scheduleAutoSave(state: GraphStateV2, delayMs = 500): void {
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    saveStateToLocalStorage(state);
  }, delayMs);
}

export function loadStateFromLocalStorage(): GraphStateV2 | null {
  return readSnapshot(STORAGE_KEY_V2);
}

export function clearStateFromLocalStorage(): boolean {
  return removeSnapshot(STORAGE_KEY_V2);
}

/**
 * Dedicated manual browser save slot (`MANUAL_SAVE_STORAGE_KEY_V2`), isolated
 * from 500ms auto-save so clean reloads or `New blank graph` never overwrite
 * explicit user snapshots.
 */
export function saveManualSnapshotToLocalStorage(state: GraphStateV2): boolean {
  return writeSnapshot(MANUAL_SAVE_STORAGE_KEY_V2, state);
}

export function loadManualSnapshotFromLocalStorage(): GraphStateV2 | null {
  return readSnapshot(MANUAL_SAVE_STORAGE_KEY_V2);
}

export function clearManualSnapshotFromLocalStorage(): boolean {
  return removeSnapshot(MANUAL_SAVE_STORAGE_KEY_V2);
}

/**
 * One-time backward-compatibility migration for pre-DEF-01 users: if the dedicated
 * manual save key is missing and the migration flag has not been set, copies any
 * non-empty legacy auto-save snapshot from `STORAGE_KEY_V2` to `MANUAL_SAVE_STORAGE_KEY_V2`.
 */
export function migrateLegacyManualSaveOnce(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    if (localStorage.getItem(MANUAL_SAVE_MIGRATED_KEY_V2) === '1') return false;
    let migrated = false;
    if (localStorage.getItem(MANUAL_SAVE_STORAGE_KEY_V2) === null) {
      const legacy = readSnapshot(STORAGE_KEY_V2);
      if (legacy && (legacy.expressions.length > 0 || legacy.activeTemplateId !== 'T-00')) {
        migrated = writeSnapshot(MANUAL_SAVE_STORAGE_KEY_V2, legacy);
      }
    }
    localStorage.setItem(MANUAL_SAVE_MIGRATED_KEY_V2, '1');
    return migrated;
  } catch {
    return false;
  }
}

export function exportStateAsJsonString(state: GraphStateV2): string {
  return JSON.stringify(state, null, 2);
}

export function downloadStateJsonFile(state: GraphStateV2): void {
  if (typeof document === 'undefined') return;
  const json = exportStateAsJsonString(state);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const slug = (state.title || 'graphstudio-session')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  a.href = url;
  a.download = `${slug || 'graphstudio'}.json`;
  a.click();
  URL.revokeObjectURL(url);
}
