import { DEFAULT_MATTING_SETTINGS } from './batchOrchestrator';
import type { MattingMode, MattingSettings } from './types';

const MATTING_SETTINGS_STORAGE_KEY = 'bg_remover_matting_v1';

export function loadInitialMattingSettings(): MattingSettings {
  try {
    const raw = globalThis.localStorage?.getItem(MATTING_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_MATTING_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<MattingSettings>;
    const mode: MattingMode =
      parsed.mode === 'auto' || parsed.mode === 'photo_ai' || parsed.mode === 'solid_graphic'
        ? parsed.mode
        : DEFAULT_MATTING_SETTINGS.mode;
    const solidTolerance =
      typeof parsed.solidTolerance === 'number' &&
      parsed.solidTolerance >= 0.7 &&
      parsed.solidTolerance <= 2.0
        ? parsed.solidTolerance
        : DEFAULT_MATTING_SETTINGS.solidTolerance;
    const removeInteriorHoles =
      typeof parsed.removeInteriorHoles === 'boolean'
        ? parsed.removeInteriorHoles
        : DEFAULT_MATTING_SETTINGS.removeInteriorHoles;
    return { mode, solidTolerance, removeInteriorHoles };
  } catch {
    return DEFAULT_MATTING_SETTINGS;
  }
}

export function persistMattingSettings(settings: MattingSettings): void {
  try {
    globalThis.localStorage?.setItem(MATTING_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Incognito / restricted storage safely ignored per conventions.md §3
  }
}
