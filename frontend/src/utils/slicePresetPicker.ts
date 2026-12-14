// Pure-function helpers for the SliceModal's per-slot preset selection.
//
// Extracted out of `SliceModal.tsx` so they can be unit-tested directly and
// so the modal component file only exports React components (the
// `react-refresh/only-export-components` lint rule requires this for HMR to
// work correctly — exporting a non-component from a component file breaks
// fast-refresh).
//
// Selection rules:
// - Tier order is local → orca_cloud → cloud → standard. Local imports
//   outrank everything else because the user explicitly imported them
//   for this install; standard (bundled) is the final fallback.
// - The backend does NOT dedup tiers, so each helper walks all four
//   and the caller relies on the order, not a single merged list.
// - `pickProcessDefault` honours a 3MF's embedded process preset when
//   it exists and isn't printer-incompatible, else its equivalent for the
//   selected printer (#4085); otherwise prefers a
//   match-on-printer pick, then unknown-compat, then plain priority --
//   preferring a middle-of-the-road layer height within each of those
//   (#2982).
// - `pickFilamentForSlot` partitions candidates into compatible/unknown
//   vs mismatch buckets and only consults the mismatch bucket when
//   the compatible bucket is empty (#1851). Material type partitions the
//   same way: a preset that states a different material than the plate
//   asks for is never the right answer (#2982).

import type {
  PresetRef,
  PresetSource,
  UnifiedPreset,
  UnifiedPresetsResponse,
} from '../api/client';
import { colorsAreSimilar, normalizeColorForCompare } from './amsHelpers';
import {
  presetCompatibility,
  type PrinterCompatibilityIndex,
} from './slicerPrinterMatch';

export type Slot = 'printer' | 'process' | 'filament';

export const SLICE_MODAL_TIER_ORDER = ['local', 'orca_cloud', 'cloud', 'standard'] as const;

const TIER_BONUS: Record<PresetSource, number> = {
  local: 1.75,
  orca_cloud: 1.5,
  cloud: 1.0,
  standard: 0.5,
};

export function refValue(ref: PresetRef): string {
  return `${ref.source}:${ref.id}`;
}

// The listing drops the Standard presets that Bambu Cloud's stock list also
// has (#3386). A ref saved with one of those — a pipeline, an AMS slot's
// preset — is pointed at the cloud twin the listing names instead.
export function listedRef(by: UnifiedPresetsResponse, ref: PresetRef): PresetRef {
  return by.stock_aliases?.[refValue(ref)] ?? ref;
}

export function pickDefault(by: UnifiedPresetsResponse, slot: Slot): PresetRef | null {
  for (const tier of SLICE_MODAL_TIER_ORDER) {
    const list = by[tier][slot];
    if (list.length > 0) {
      return { source: list[0].source, id: list[0].id };
    }
  }
  return null;
}

// Resolve a PresetRef back to its UnifiedPreset within the named slot, or
// null if it no longer resolves (e.g. the preset was deleted between the
// listing fetch and selection).
export function findPreset(
  by: UnifiedPresetsResponse,
  ref: PresetRef | null,
  slot: Slot,
): UnifiedPreset | null {
  if (!ref) return null;
  return by[ref.source][slot].find((p) => p.id === ref.id) ?? null;
}

// Find a preset by exact name across tiers (local → cloud → standard). Used
// to honour the printer / process preset names a 3MF was prepared with.
export function findPresetByName(
  by: UnifiedPresetsResponse,
  slot: Slot,
  name: string | null | undefined,
): PresetRef | null {
  if (!name) return null;
  for (const tier of SLICE_MODAL_TIER_ORDER) {
    const p = by[tier][slot].find((x) => x.name === name);
    if (p) return { source: p.source, id: p.id };
  }
  return null;
}

// Process default: honour the process preset the 3MF was prepared with
// (preferredName) when it's available and not incompatible with the selected
// printer; when preferredName belongs to a different printer model (e.g.
// "0.08mm High Quality @BBL H2C" on a P2S), match the target printer's sibling
// process preset with the same layer height and quality intent (#4085), before
// falling back to fallbackDefaultName or 0.20mm Standard (#1325).
export function pickProcessDefault(
  by: UnifiedPresetsResponse,
  printerName: string | null,
  compatIndex: PrinterCompatibilityIndex,
  preferredName?: string | null,
  fallbackDefaultName?: string | null,
): PresetRef | null {
  if (preferredName) {
    const exact = findPresetByName(by, 'process', preferredName);
    if (exact) {
      const p = findPreset(by, exact, 'process');
      if (p && presetCompatibility(p, 'process', printerName, compatIndex) !== 'mismatch') {
        return exact;
      }
    }
    const crossMatched = findCrossPrinterProcessMatch(by, printerName, compatIndex, preferredName, fallbackDefaultName);
    if (crossMatched) return crossMatched;
  }

  if (fallbackDefaultName) {
    const fallback = findPresetByName(by, 'process', fallbackDefaultName);
    if (fallback) {
      const p = findPreset(by, fallback, 'process');
      if (p && presetCompatibility(p, 'process', printerName, compatIndex) !== 'mismatch') {
        return fallback;
      }
    }
  }
  const base = processBaseName(preferredName);
  const targetHeight = layerHeightOf(preferredName) ?? DEFAULT_LAYER_HEIGHT_MM;
  for (const wanted of ['match', 'unknown'] as const) {
    const byTier = SLICE_MODAL_TIER_ORDER.map((tier) =>
      by[tier].process.filter(
        (p) => presetCompatibility(p, 'process', printerName, compatIndex) === wanted,
      ),
    );
    if (base) {
      for (const candidates of byTier) {
        const same = candidates.find((p) => processBaseName(p.name) === base);
        if (same) return { source: same.source, id: same.id };
      }
    }
    for (const candidates of byTier) {
      const chosen = preferLayerHeight(candidates, targetHeight);
      if (chosen) return { source: chosen.source, id: chosen.id };
    }
  }
  return pickDefault(by, 'process');
}

// Bambu's default layer height, and the one its own presets are named
// "Standard" at. Used only to order candidates that are equally valid.
const DEFAULT_LAYER_HEIGHT_MM = 0.2;

// Leading "<n>mm" on a process preset name — "0.20mm Standard @BBL X1C".
const PROCESS_LAYER_HEIGHT = /^\s*([\d.]+)\s*mm\b/i;

// The printer a process preset is for, from its " @" on: "@BBL X1C",
// "@BBL H2D 0.6 nozzle".
const PROCESS_PRINTER_SUFFIX = /\s*@.*$/;

/** A process preset's name without the printer it is for (#4085), or null. */
function processBaseName(name: string | null | undefined): string | null {
  if (!name || !PROCESS_PRINTER_SUFFIX.test(name)) return null;
  const base = name.replace(PROCESS_PRINTER_SUFFIX, '').trim().toLowerCase();
  return base || null;
}

/** The layer height a process preset's name starts with, or null. */
function layerHeightOf(name: string | null | undefined): number | null {
  const match = name ? PROCESS_LAYER_HEIGHT.exec(name) : null;
  const height = match ? Number.parseFloat(match[1]) : Number.NaN;
  return Number.isFinite(height) && height > 0 ? height : null;
}

function parseProcessIntent(name: string): { height: number; descriptor: string } | null {
  const match = PROCESS_LAYER_HEIGHT.exec(name);
  if (!match) return null;
  const height = Number.parseFloat(match[1]);
  if (!Number.isFinite(height) || height <= 0) return null;
  const afterHeight = name.slice(match[0].length);
  const beforeAt = afterHeight.split('@')[0] ?? '';
  const descriptor = beforeAt.trim().toLowerCase().replace(/\s+/g, ' ');
  return { height, descriptor };
}

function descriptorSimilarity(sourceDesc: string, candidateDesc: string): number {
  if (!sourceDesc || !candidateDesc) return 0;
  if (sourceDesc === candidateDesc) return 4;
  // Normalise Bambu's cross-series naming synonyms ("0.08mm High Quality @BBL H2C"
  // vs "0.08mm Extra Fine @BBL X1C" or "0.16mm High Quality" vs "0.16mm Optimal").
  const fineGroup = new Set(['high quality', 'extra fine', 'fine', 'optimal']);
  if (fineGroup.has(sourceDesc) && fineGroup.has(candidateDesc)) return 2;
  if (candidateDesc.includes(sourceDesc) || sourceDesc.includes(candidateDesc)) return 2;
  return 0;
}

function findCrossPrinterProcessMatch(
  by: UnifiedPresetsResponse,
  printerName: string | null,
  compatIndex: PrinterCompatibilityIndex,
  preferredName: string,
  fallbackDefaultName?: string | null,
): PresetRef | null {
  if (!printerName) return null;
  const intent = parseProcessIntent(preferredName);
  if (!intent) return null;

  // When the source 3MF simply used its own printer's generic "0.20mm Standard"
  // baseline and the user configured an explicit fallback default preset, let
  // their configured fallback win; deliberate layer heights (0.08, 0.12, 0.16,
  // 0.24, 0.28) or specialized profiles (Strength, High Quality, Draft) adapt.
  if (
    fallbackDefaultName &&
    Math.abs(intent.height - DEFAULT_LAYER_HEIGHT_MM) < 0.005 &&
    (intent.descriptor === '' || intent.descriptor === 'standard')
  ) {
    return null;
  }

  let best: { ref: PresetRef; score: number } | null = null;
  for (const tier of SLICE_MODAL_TIER_ORDER) {
    for (const p of by[tier].process) {
      if (presetCompatibility(p, 'process', printerName, compatIndex) !== 'match') continue;
      const cand = parseProcessIntent(p.name);
      if (!cand) continue;
      const diff = Math.abs(cand.height - intent.height);
      if (diff > 0.021) continue;
      const heightScore = (0.025 - diff) * 1000; // exact height dominates (~25 pts vs ~5 pts)
      const descScore = descriptorSimilarity(intent.descriptor, cand.descriptor) * 3;
      const score = heightScore + descScore + TIER_BONUS[tier];
      if (best == null || score > best.score) {
        best = { ref: { source: p.source, id: p.id }, score };
      }
    }
  }
  return best?.ref ?? null;
}

/**
 * Pick the best of a set of process presets that are all equally compatible.
 *
 * Tier order says which *source* to prefer, but within one tier the list is
 * alphabetical, and alphabetical order on Bambu's naming scheme puts the
 * finest layer height first. So the auto-pick landed on `0.08mm Extra Fine`
 * for an X1C and `0.06mm Fine` for an A1 mini — a correct preset, but the
 * slowest one the slicer ships, silently chosen for every slice that didn't
 * name its own process (#2982).
 *
 * Preferring the height nearest ``target`` (0.2mm, or the file's own, #4085)
 * gives the same answer a person would: `0.20mm Standard` where it exists,
 * and the closest thing to it otherwise. Ties break toward the coarser
 * height, then toward the earlier name, so the result stays deterministic. A
 * name with no readable height sorts last but is still eligible — an
 * imported preset called "My Draft" must remain pickable when it is the only
 * candidate.
 */
function preferLayerHeight(candidates: UnifiedPreset[], target: number): UnifiedPreset | null {
  let best: UnifiedPreset | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestHeight = Number.NEGATIVE_INFINITY;
  for (const p of candidates) {
    const height = layerHeightOf(p.name);
    const distance = height != null ? Math.abs(height - target) : Number.POSITIVE_INFINITY;
    if (best == null || distance < bestDistance
      || (distance === bestDistance && height != null && height > bestHeight)) {
      best = p;
      bestDistance = distance;
      bestHeight = height ?? Number.NEGATIVE_INFINITY;
    }
  }
  return best;
}

/**
 * True when ``preset`` states a material and it is not the one the plate slot
 * asks for.
 *
 * Deliberately three-valued in effect: a preset with no stated material is not
 * "different", it is unknown, and stays eligible. 32 profiles in the shipped
 * BBL bundle inherit from a parent the bundle doesn't contain, so their
 * material genuinely cannot be resolved — excluding those would leave slots
 * with nothing to pick.
 */
export function statesDifferentMaterial(
  preset: Pick<UnifiedPreset, 'filament_type'>,
  requiredType: string,
): boolean {
  const required = requiredType.trim().toUpperCase();
  const stated = (preset.filament_type ?? '').trim().toUpperCase();
  return Boolean(required) && Boolean(stated) && required !== stated;
}

export function pickFilamentForSlot(
  by: UnifiedPresetsResponse,
  required: { type: string; color: string },
  printerName: string | null,
  compatIndex: PrinterCompatibilityIndex,
): PresetRef | null {
  // Score every filament preset against the plate slot's required (type,
  // colour) and pick the highest. Mirrors the AMS slot-mapping match in the
  // print/schedule modal: type match dominates, exact-colour-match bumps over
  // similar-colour-match, and a small per-tier bonus breaks ties so cloud
  // user customisations win over standard bundled fallbacks of equal merit.
  //
  // Compatibility is a hard partition, not a soft penalty (#1851). The legacy
  // -100 demote let a printer-mismatched preset still win when the plate's
  // (type, colour) happened to match it better than the colour-default
  // standard preset on the right printer — e.g. an unused slot whose embedded
  // colour matched `Generic PLA @BBL H2C` but not the off-the-shelf
  // `Bambu PLA Basic @BBL A1`. The propagated slot-1 then poisoned every
  // unused slot via `substitute_unused_plate_filaments`, and the CLI rejected
  // the slice with "filament preset Generic PLA @BBL H2C (slot 1) is not
  // compatible with printer Bambu Lab A1 0.4 nozzle". Hard-skipping mismatches
  // while we still have any compatible/unknown candidate eliminates that
  // poisoning at the source; the mismatch tier is only consulted when no
  // printer-correct alternative exists, which preserves the graceful-degrade
  // behaviour for presets registries that genuinely have nothing for the
  // selected printer.
  //
  // Material is the second hard partition (#2982). A preset that states a
  // material the plate did not ask for is not a worse answer, it is the wrong
  // one: printing a PLA plate with a PETG profile means the wrong nozzle
  // temperature, the wrong bed temperature and the wrong flow. It used to be
  // only a missed +10 bonus, which a colour hit plus a tier bonus could
  // outweigh — and did, every time, once the standard tier's `filament_type`
  // turned out to be null for every preset it listed: an A1 mini offered
  // `Bambu PETG Basic` for a PLA plate, a P1S offered `Bambu PC`. Fixing the
  // sidecar to report the material restores the signal; skipping a stated
  // mismatch is what stops a wrong material from ever winning on colour again,
  // whatever a future registry reports.
  //
  // A preset that states NO material stays eligible — that is "don't know",
  // not "different", and 32 profiles in the shipped bundle inherit from a
  // parent it doesn't contain, so their material is genuinely unknown. The
  // same asymmetry `presetCompatibility` applies to printers.
  const reqType = required.type.trim().toUpperCase();
  const reqColor = normalizeColorForCompare(required.color);

  let bestCompatible: { ref: PresetRef; score: number } | null = null;
  let bestMismatch: { ref: PresetRef; score: number } | null = null;
  let bestWrongType: { ref: PresetRef; score: number } | null = null;
  let bestWrongTypeMismatch: { ref: PresetRef; score: number } | null = null;
  for (const tier of SLICE_MODAL_TIER_ORDER) {
    for (const p of by[tier].filament) {
      let score = 0;
      const presetType = (p.filament_type ?? '').trim().toUpperCase();
      const presetColor = normalizeColorForCompare(p.filament_colour ?? '');
      if (reqType && presetType && reqType === presetType) score += 10;
      if (reqColor && presetColor) {
        if (presetColor === reqColor) score += 5;
        else if (colorsAreSimilar(p.filament_colour ?? '', required.color)) score += 2;
      }
      score += TIER_BONUS[tier];
      const ref = { source: p.source, id: p.id };
      if (statesDifferentMaterial(p, reqType)) {
        // Still split by printer: with no preset of the plate's material at
        // all, a wrong-printer pick is refused by the slicer outright, so it
        // must not beat one the selected printer can take.
        if (presetCompatibility(p, 'filament', printerName, compatIndex) === 'mismatch') {
          if (bestWrongTypeMismatch == null || score > bestWrongTypeMismatch.score) {
            bestWrongTypeMismatch = { ref, score };
          }
        } else if (bestWrongType == null || score > bestWrongType.score) {
          bestWrongType = { ref, score };
        }
      } else if (presetCompatibility(p, 'filament', printerName, compatIndex) === 'mismatch') {
        if (bestMismatch == null || score > bestMismatch.score) {
          bestMismatch = { ref, score };
        }
      } else if (bestCompatible == null || score > bestCompatible.score) {
        bestCompatible = { ref, score };
      }
    }
  }
  if (bestCompatible != null) return bestCompatible.ref;
  if (bestMismatch != null) return bestMismatch.ref;
  // Nothing of the right material anywhere. Better a wrong-material preset the
  // user can see and change in the dropdown than a null the modal renders as
  // an empty slot, which is what shipped before the partition existed.
  if (bestWrongType != null) return bestWrongType.ref;
  if (bestWrongTypeMismatch != null) return bestWrongTypeMismatch.ref;
  // Final fallback when there are no filament presets at all (empty
  // registry) — pickDefault returns null in that case too, but keeping the
  // call mirrors the rest of the picker logic for shape consistency.
  return pickDefault(by, 'filament');
}
