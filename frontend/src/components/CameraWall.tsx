import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueries } from '@tanstack/react-query';
import { Settings as SettingsIcon } from 'lucide-react';
import { DEFAULT_CAM_WALL_TILE_SIZE, camWallGridClasses } from './camWallTileSize';
import { CameraTile, type CameraTileMode, type CameraTilePreheat, type CameraTileStatusMode } from './CameraTile';
import { CameraTileControls } from './CameraTileControls';
import type { CamWallControlsMode } from './camWallControls';
import { filterKnownHMSErrors } from './HMSErrorModal';
import { api, type PrinterStatus, type SharedAmsTray } from '../api/client';
import type { TimeFormat } from '../utils/date';

// The wall only ever reads these three fields off a printer, so it asks for no
// more than that. Printer[] satisfies this structurally, and so does the
// smaller payload the token-authenticated kiosk feed returns (#2531) — which
// deliberately carries neither serial number nor IP.
export type CameraWallSourceMode = 'chamber' | 'external' | 'both';

export interface CameraWallPrinter {
  id: number;
  name: string;
  camera_rotation?: number;
  external_camera_enabled?: boolean;
  external_camera_url?: string | null;
  has_external_camera?: boolean;
}

function printerHasExternal(p: CameraWallPrinter): boolean {
  return Boolean(p.has_external_camera || (p.external_camera_enabled && p.external_camera_url));
}

// What a tile draws from a printer's status. PrinterStatus satisfies it; so
// does CamWallPrinter, which is how the kiosk page feeds the same component
// without the JWT-gated per-printer status endpoint.
export interface CameraWallStatus {
  connected?: boolean;
  state?: string | null;
  progress?: number | null;
  remaining_time?: number | null;
  layer_num?: number | null;
  total_layers?: number | null;
  subtask_name?: string | null;
  gcode_file?: string | null;
  hms_errors?: PrinterStatus['hms_errors'];
  chamber_light?: boolean;
  // A queue job heating the printer before it is sent (#3839).
  queue_preheat?: CameraTilePreheat | null;
  awaiting_plate_clear?: boolean;
  temperatures?: {
    nozzle?: number;
    nozzle_2?: number;
    bed?: number;
    chamber?: number;
  };
  ams_trays?: SharedAmsTray[];
}

function extractAmsTrays(status?: PrinterStatus): SharedAmsTray[] {
  if (!status) return [];
  const trays: SharedAmsTray[] = [];
  for (const unit of status.ams ?? []) {
    for (const t of unit.tray ?? []) {
      if (t.tray_type || t.tray_color) {
        trays.push({
          ams_id: unit.id,
          slot_id: t.id,
          type: t.tray_sub_brands || t.tray_type || 'Filament',
          color: t.tray_color ?? null,
          remain: t.remain ?? null,
        });
      }
    }
  }
  const vtTrays = Array.isArray(status.vt_tray) ? status.vt_tray : status.vt_tray ? [status.vt_tray] : [];
  for (const vt of vtTrays) {
    if (vt.tray_type || vt.tray_color) {
      trays.push({
        ams_id: -1,
        slot_id: vt.id ?? 254,
        type: vt.tray_sub_brands || vt.tray_type || 'Filament',
        color: vt.tray_color ?? null,
        remain: vt.remain ?? null,
      });
    }
  }
  return trays;
}

interface CameraWallProps {
  printers: CameraWallPrinter[];
  maxLive: number;
  snapshotIntervalSec: number;
  statusMode: CameraTileStatusMode;
  onChangeMaxLive: (next: number) => void;
  onChangeSnapshotIntervalSec: (next: number) => void;
  onChangeStatusMode: (next: CameraTileStatusMode) => void;
  // Omitted on a kiosk wall: a TV has no pointer, and click-through would open
  // a page the wall's token cannot authenticate. Tiles render inert instead.
  onTileClick?: (printerId: number, printerName: string, source?: 'chamber' | 'external') => void;
  cameraSource?: CameraWallSourceMode;
  onChangeCameraSource?: (next: CameraWallSourceMode) => void;
  // Supplied by the kiosk page, which polls one feed for the whole wall. When
  // absent the component fetches per-printer status itself, reusing the
  // ['printerStatus', id] cache the printer cards already populate.
  statuses?: Map<number, CameraWallStatus | undefined>;
  // Kiosk walls hide the settings popover — the knobs come from the URL, and
  // there is nobody standing at the screen to turn them.
  showSettings?: boolean;
  // 1=S, 2=M, 3=L, 4=XL, the same scale as the printer cards (#2735). Sets how
  // many tiles share a row; the tiles stay 16:9.
  tileSize?: number;
  // Pause/resume, stop and the chamber light on each tile (#3479), for a user
  // with printers:control. Never on a kiosk wall: nobody stands at a TV, and
  // its token is read-only.
  showControls?: boolean;
  // Whether those controls wait for hover or are always shown. The setting is
  // offered only on a wall that has the controls.
  controlsMode?: CamWallControlsMode;
  onChangeControlsMode?: (next: CamWallControlsMode) => void;
  timeFormat?: TimeFormat;
}

const MIN_MAX_LIVE = 1;
const MAX_MAX_LIVE = 16;
const MIN_SNAPSHOT_SEC = 2;
const MAX_SNAPSHOT_SEC = 60;
const STATUS_MODES: CameraTileStatusMode[] = ['off', 'compact', 'full'];
const CONTROLS_MODES: CamWallControlsMode[] = ['hover', 'always'];
const CAMERA_SOURCE_MODES: CameraWallSourceMode[] = ['chamber', 'external', 'both'];

export function CameraWall({
  printers,
  maxLive,
  snapshotIntervalSec,
  statusMode,
  onTileClick,
  cameraSource: cameraSourceProp,
  onChangeCameraSource,
  onChangeMaxLive,
  onChangeSnapshotIntervalSec,
  onChangeStatusMode,
  statuses,
  showSettings: settingsEnabled = true,
  tileSize = DEFAULT_CAM_WALL_TILE_SIZE,
  showControls = false,
  controlsMode = 'hover',
  onChangeControlsMode,
  timeFormat = 'system',
}: CameraWallProps) {
  const { t } = useTranslation();
  const tileRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const [internalCameraSource, setInternalCameraSource] = useState<CameraWallSourceMode>(() => {
    try {
      const saved = localStorage.getItem('camWallCameraSource');
      if (saved === 'external' || saved === 'both' || saved === 'chamber') return saved;
    } catch {
      // Ignore storage errors
    }
    return 'chamber';
  });
  const [tileSourceOverrides, setTileSourceOverrides] = useState<Record<number, 'chamber' | 'external'>>({});
  const cameraSource = cameraSourceProp ?? internalCameraSource;
  const setCameraSource = (next: CameraWallSourceMode) => {
    setTileSourceOverrides({});
    if (cameraSourceProp === undefined) {
      setInternalCameraSource(next);
      try {
        localStorage.setItem('camWallCameraSource', next);
      } catch {
        // Ignore storage errors
      }
    }
    onChangeCameraSource?.(next);
  };
  const anyPrinterHasExternal = useMemo(() => printers.some(printerHasExternal), [printers]);

  // Reuses the same ['printerStatus', id] cache that each PrinterCard
  // populates, so flipping between Cards and Cam Wall is instant. Skipped
  // entirely when the caller already has the statuses — the kiosk page polls
  // one feed for the whole wall, and its token cannot reach this endpoint.
  const ownQueries = statuses ? [] : printers;
  const statusQueries = useQueries({
    queries: ownQueries.map((p) => ({
      queryKey: ['printerStatus', p.id],
      queryFn: () => api.getPrinterStatus(p.id),
      staleTime: 5000,
    })),
  });
  const fetchedStatuses = useMemo(() => {
    const map = new Map<number, CameraWallStatus | undefined>();
    ownQueries.forEach((p, i) => {
      const data = statusQueries[i]?.data;
      if (data) {
        map.set(p.id, {
          ...data,
          ams_trays: extractAmsTrays(data),
        });
      } else {
        map.set(p.id, undefined);
      }
    });
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [printers, statusQueries, statuses]);
  const statusByPrinter = statuses ?? fetchedStatuses;
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(() => new Set());
  const [showSettings, setShowSettings] = useState(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);

  const wallTiles = useMemo(() => {
    const items: Array<{
      tileKey: string;
      printer: CameraWallPrinter;
      source: 'chamber' | 'external';
      displayName: string;
      hasExternal: boolean;
    }> = [];
    for (const p of printers) {
      const hasExt = printerHasExternal(p);
      if (cameraSource === 'both' && hasExt) {
        items.push({
          tileKey: `${p.id}:chamber`,
          printer: p,
          source: 'chamber',
          displayName: `${p.name} (Chamber)`,
          hasExternal: true,
        });
        items.push({
          tileKey: `${p.id}:external`,
          printer: p,
          source: 'external',
          displayName: `${p.name} (External)`,
          hasExternal: true,
        });
      } else {
        const defaultSrc: 'chamber' | 'external' = cameraSource === 'external' && hasExt ? 'external' : 'chamber';
        const effectiveSrc = hasExt ? (tileSourceOverrides[p.id] ?? defaultSrc) : 'chamber';
        items.push({
          tileKey: String(p.id),
          printer: p,
          source: effectiveSrc,
          displayName: p.name,
          hasExternal: hasExt,
        });
      }
    }
    return items;
  }, [printers, cameraSource, tileSourceOverrides]);

  useEffect(() => {
    if (!showSettings) return;
    const handler = (e: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setShowSettings(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showSettings]);

  // IntersectionObserver: a tile is "visible" when ≥40% of it is on-screen.
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        setVisibleKeys((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.tileKey;
            if (!key) continue;
            if (entry.isIntersecting) next.add(key);
            else next.delete(key);
          }
          return next;
        });
      },
      { threshold: 0.4 },
    );

    for (const [key, el] of tileRefs.current) {
      if (el && wallTiles.some((wt) => wt.tileKey === key)) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [wallTiles]);

  const modeByTile = useMemo(() => {
    const map = new Map<string, CameraTileMode>();
    let liveBudget = Math.max(0, maxLive);
    for (const item of wallTiles) {
      const connected = statusByPrinter.get(item.printer.id)?.connected ?? false;
      if (!visibleKeys.has(item.tileKey) || !connected) {
        map.set(item.tileKey, 'paused');
        continue;
      }
      if (liveBudget > 0) {
        map.set(item.tileKey, 'live');
        liveBudget -= 1;
      } else {
        map.set(item.tileKey, 'snapshot');
      }
    }
    return map;
  }, [wallTiles, visibleKeys, maxLive, statusByPrinter]);

  if (printers.length === 0) {
    return (
      <div className="rounded-lg border border-bambu-dark-tertiary bg-bambu-dark p-6 text-center text-bambu-gray">
        {t('printers.camWall.noPrinters')}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-bambu-gray">
        <span>
          {t('printers.camWall.summary', {
            live: Array.from(modeByTile.values()).filter((m) => m === 'live').length,
            snap: Array.from(modeByTile.values()).filter((m) => m === 'snapshot').length,
            total: wallTiles.length,
          })}
        </span>
        {/* Not merely hidden — a kiosk wall must not carry a focusable control
            it cannot act on. CSS-hiding would leave it tabbable. */}
        {settingsEnabled && (
        <div className="relative" ref={settingsRef}>
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            className="flex h-7 items-center gap-1 rounded-md border border-bambu-dark-tertiary bg-bambu-dark px-2 text-white hover:bg-bambu-dark-tertiary"
            title={t('printers.camWall.settings.title')}
          >
            <SettingsIcon className="h-3.5 w-3.5" />
            <span>{t('printers.camWall.settings.title')}</span>
          </button>
          {showSettings && (
            <div className="absolute right-0 top-9 z-30 w-72 space-y-3 rounded-lg border border-bambu-dark-tertiary bg-bambu-dark-secondary p-3 shadow-xl">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-white">
                  {t('printers.camWall.settings.maxLive')}
                </span>
                <input
                  type="number"
                  min={MIN_MAX_LIVE}
                  max={MAX_MAX_LIVE}
                  value={maxLive}
                  onChange={(e) => {
                    const n = Math.min(
                      MAX_MAX_LIVE,
                      Math.max(MIN_MAX_LIVE, Number(e.target.value) || MIN_MAX_LIVE),
                    );
                    onChangeMaxLive(n);
                  }}
                  className="w-full rounded-md border border-bambu-dark-tertiary bg-bambu-dark px-2 py-1 text-sm text-white"
                />
                <span className="block text-[11px] text-bambu-gray">
                  {t('printers.camWall.settings.maxLiveHint')}
                </span>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-white">
                  {t('printers.camWall.settings.snapshotInterval')}
                </span>
                <input
                  type="number"
                  min={MIN_SNAPSHOT_SEC}
                  max={MAX_SNAPSHOT_SEC}
                  value={snapshotIntervalSec}
                  onChange={(e) => {
                    const n = Math.min(
                      MAX_SNAPSHOT_SEC,
                      Math.max(MIN_SNAPSHOT_SEC, Number(e.target.value) || MIN_SNAPSHOT_SEC),
                    );
                    onChangeSnapshotIntervalSec(n);
                  }}
                  className="w-full rounded-md border border-bambu-dark-tertiary bg-bambu-dark px-2 py-1 text-sm text-white"
                />
                <span className="block text-[11px] text-bambu-gray">
                  {t('printers.camWall.settings.snapshotIntervalHint')}
                </span>
              </label>
              <div className="space-y-1">
                <span className="block text-xs font-medium text-white">
                  {t('printers.camWall.settings.statusOverlay')}
                </span>
                <div
                  role="radiogroup"
                  aria-label={t('printers.camWall.settings.statusOverlay')}
                  className="flex overflow-hidden rounded-md border border-bambu-dark-tertiary"
                >
                  {STATUS_MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={statusMode === m}
                      onClick={() => onChangeStatusMode(m)}
                      className={`flex-1 px-2 py-1 text-xs ${
                        statusMode === m
                          ? 'bg-bambu-green text-black font-semibold'
                          : 'bg-bambu-dark text-white hover:bg-bambu-dark-tertiary'
                      }`}
                    >
                      {t(`printers.camWall.statusMode.${m}`)}
                    </button>
                  ))}
                </div>
                <span className="block text-[11px] text-bambu-gray">
                  {t('printers.camWall.settings.statusOverlayHint')}
                </span>
              </div>
              {anyPrinterHasExternal && (
                <div className="space-y-1">
                  <span className="block text-xs font-medium text-white">
                    {t('printers.camWall.settings.cameraSource', 'Camera source')}
                  </span>
                  <div
                    role="radiogroup"
                    aria-label={t('printers.camWall.settings.cameraSource', 'Camera source')}
                    className="flex overflow-hidden rounded-md border border-bambu-dark-tertiary"
                  >
                    {CAMERA_SOURCE_MODES.map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="radio"
                        aria-checked={cameraSource === m}
                        onClick={() => setCameraSource(m)}
                        className={`flex-1 px-2 py-1 text-xs ${
                          cameraSource === m
                            ? 'bg-bambu-green text-black font-semibold'
                            : 'bg-bambu-dark text-white hover:bg-bambu-dark-tertiary'
                        }`}
                      >
                        {m === 'chamber'
                          ? t('camera.sourceChamber', 'Chamber')
                          : m === 'external'
                            ? t('camera.sourceExternal', 'External')
                            : t('camera.sourceBoth', 'Both')}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {showControls && onChangeControlsMode && (
                <div className="space-y-1">
                  <span className="block text-xs font-medium text-white">
                    {t('printers.camWall.settings.controls')}
                  </span>
                  <div
                    role="radiogroup"
                    aria-label={t('printers.camWall.settings.controls')}
                    className="flex overflow-hidden rounded-md border border-bambu-dark-tertiary"
                  >
                    {CONTROLS_MODES.map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="radio"
                        aria-checked={controlsMode === m}
                        onClick={() => onChangeControlsMode(m)}
                        className={`flex-1 px-2 py-1 text-xs ${
                          controlsMode === m
                            ? 'bg-bambu-green text-black font-semibold'
                            : 'bg-bambu-dark text-white hover:bg-bambu-dark-tertiary'
                        }`}
                      >
                        {t(`printers.camWall.controlsMode.${m}`)}
                      </button>
                    ))}
                  </div>
                  <span className="block text-[11px] text-bambu-gray">
                    {t('printers.camWall.settings.controlsHint')}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
        )}
      </div>

      <div className={`grid gap-3 ${camWallGridClasses(tileSize)}`} data-testid="camwall-grid">
        {wallTiles.map((item) => {
          const p = item.printer;
          const mode = modeByTile.get(item.tileKey) ?? 'paused';
          const status = statusByPrinter.get(p.id);
          return (
            <div
              key={item.tileKey}
              ref={(el) => {
                tileRefs.current.set(item.tileKey, el);
              }}
              data-printer-id={p.id}
              data-tile-key={item.tileKey}
              className="group/tile relative"
            >
              <CameraTile
                printerId={p.id}
                printerName={item.displayName}
                source={item.source}
                cameraRotation={p.camera_rotation}
                mode={mode}
                snapshotIntervalMs={snapshotIntervalSec * 1000}
                connected={statusByPrinter.get(p.id)?.connected ?? false}
                statusMode={statusMode}
                printerState={statusByPrinter.get(p.id)?.state ?? null}
                progress={statusByPrinter.get(p.id)?.progress ?? null}
                remainingMin={statusByPrinter.get(p.id)?.remaining_time ?? null}
                layerNum={statusByPrinter.get(p.id)?.layer_num ?? null}
                totalLayers={statusByPrinter.get(p.id)?.total_layers ?? null}
                printName={
                  statusByPrinter.get(p.id)?.subtask_name ??
                  statusByPrinter.get(p.id)?.gcode_file ??
                  null
                }
                hmsErrorCount={
                  filterKnownHMSErrors(statusByPrinter.get(p.id)?.hms_errors ?? []).length
                }
                queuePreheat={status?.queue_preheat ?? null}
                timeFormat={timeFormat}
                awaitingPlateClear={statusByPrinter.get(p.id)?.awaiting_plate_clear ?? false}
                temperatures={statusByPrinter.get(p.id)?.temperatures ?? status?.temperatures ?? null}
                amsTrays={statusByPrinter.get(p.id)?.ams_trays}
                onClick={
                  onTileClick
                    ? () => (item.source === 'external' ? onTileClick(p.id, p.name, 'external') : onTileClick(p.id, p.name))
                    : undefined
                }
              />
              {settingsEnabled && item.hasExternal && cameraSource !== 'both' && (
                <div className="absolute left-2 bottom-2 z-10 inline-flex items-center rounded bg-black/75 p-0.5 border border-white/15 text-[10px] opacity-0 transition-opacity focus-within:opacity-100 group-hover/tile:opacity-100 [@media(hover:none)]:opacity-100">
                  <button
                    type="button"
                    onClick={() => setTileSourceOverrides((prev) => ({ ...prev, [p.id]: 'chamber' }))}
                    className={`px-1.5 py-0.5 rounded font-medium ${
                      item.source === 'chamber' ? 'bg-bambu-green text-black' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    Chamber
                  </button>
                  <button
                    type="button"
                    onClick={() => setTileSourceOverrides((prev) => ({ ...prev, [p.id]: 'external' }))}
                    className={`px-1.5 py-0.5 rounded font-medium ${
                      item.source === 'external' ? 'bg-bambu-green text-black' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    External
                  </button>
                </div>
              )}
              {/* Beside the tile, not in it: the tile is a button. Shown on
                  hover or focus where there is a pointer, always on a touch
                  screen, which has no hover. */}
              {showControls && (
                <div
                  data-testid="camwall-tile-controls"
                  className={`absolute right-2 top-8 ${
                    controlsMode === 'always'
                      ? ''
                      : 'opacity-0 transition-opacity focus-within:opacity-100 group-hover/tile:opacity-100 [@media(hover:none)]:opacity-100'
                  }`}
                >
                  <CameraTileControls
                    printerId={p.id}
                    printerName={p.name}
                    connected={status?.connected ?? false}
                    printerState={status?.state ?? null}
                    chamberLight={status?.chamber_light ?? null}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
