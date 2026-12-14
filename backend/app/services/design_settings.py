"""Carry a 3MF designer's own process tweaks across a re-slice (#2622).

A MakerWorld model is often published with deliberate deviations from the stock
Bambu process preset — 5 walls, 100% infill, a 0.1mm first layer. Re-slicing that
file for a different printer used to drop every one of them: ``--load-settings``
is authoritative, so the picked process preset wins over the 3MF's embedded
``Metadata/project_settings.config``.

We do not have to *compute* what the designer changed. BambuStudio already did,
and wrote the answer into the file:

    different_settings_to_system = [
        "enable_support;inner_wall_speed;sparse_infill_density;...",   # [0]  process
        "filament_change_length;filament_prime_volume",                # [1..N] filaments
        "machine_start_gcode;bed_custom_model;...",                    # [-1] printer
    ]

The array is ``1 + len(filament_settings_id) + 1`` long — verified against real
files at 2, 3 and 4 filament slots. Index 0 is exactly the set of process keys
that differ from the system preset, which is the reporter's step 1 for free: no
baseline resolution, no shipping BBL profiles into Bambuddy, and no new endpoint
on the slicer sidecar (which exposes bundled presets by name only, with no way to
flatten one).

Delivery is the mechanism ``_patch_process_support_settings`` already proved in
#1881: write the values into the process JSON that goes out as ``--load-settings``.
For a "standard" preset pick that JSON is a ``{inherits: …}`` stub, so the keys we
write are the *child* in the inherits chain and win over the flattened parent.

Not every key is safe to carry, though. Real files put ``inner_wall_speed``,
``outer_wall_speed`` and ``prime_tower_max_speed`` in that list — values tuned for
the designer's machine that can be plain wrong, or out of range, on the target.
Those are classified :data:`PRINTER_COUPLED` and offered unticked; the caller
decides. Nothing is applied that the caller did not ask for by name.
"""

from __future__ import annotations

import json
import logging
import zipfile
from io import BytesIO
from typing import Any, NamedTuple

logger = logging.getLogger(__name__)

_PROJECT_SETTINGS = "Metadata/project_settings.config"


class DesignOverride(NamedTuple):
    """One process setting the designer changed away from the system preset."""

    key: str
    value: Any
    printer_coupled: bool
    # Set for the handful of keys that *define* the picked process preset —
    # see :data:`_PRESET_DEFINING`. Offered like printer-coupled ones, never
    # pre-selected, because the user's preset pick has to win over the file.
    preset_defining: bool = False


# Process keys whose sane value depends on the machine, not on the design intent.
# The designer picked these for *their* printer's kinematics, chamber and hotend;
# carrying them onto another model risks a slice that is merely slower/uglier —
# or a hard range-validation reject from the CLI, which is how the very first
# slicer spike died. Offered, but never pre-selected.
#
# Matching is by exact key OR by suffix/substring rule below, because Bambu's
# process schema has dozens of per-feature speed keys and an exhaustive literal
# list would rot on every slicer release.
_PRINTER_COUPLED_EXACT: frozenset[str] = frozenset(
    {
        "default_acceleration",
        "independent_support_layer_height",
        "precise_z_height",
        "travel_acceleration",
        "enable_wrapping_detection",
    }
)

# Substring rules for the families that are always machine-coupled. Kept
# deliberately narrow: "speed", "acceleration"/"accel" and "jerk" are the
# kinematic families, "fan"/"temperature" follow the hotend and chamber, and
# "prime_tower" follows the target's toolchange hardware.
_PRINTER_COUPLED_SUBSTRINGS: tuple[str, ...] = (
    # Prime-tower geometry (and whether there is one at all) follows the target's
    # extruder count and bed, not the design — a real file carries five of these.
    "prime_tower",
    "_speed",
    "speed_",
    "acceleration",
    "_accel",
    "jerk",
    "fan_speed",
    "_temperature",
    "temperature_",
)


# Process keys whose value *is* the preset the user picked. "0.08mm High
# Quality" is not a name with a layer height attached — the layer height is
# what the preset is, and the same holds for the first layer it starts on.
#
# Carrying these from the file would quietly undo an explicit pick: choose the
# 0.08 preset for a MakerWorld file whose designer moved layer height to 0.2
# and, with every non-printer-coupled key pre-selected, the slice comes out at
# 0.2 while the dropdown still reads 0.08. The designer's value stays on offer
# — a re-slice that genuinely wants the design's layer height is one tick away
# — but nothing here is applied without the user saying so.
_PRESET_DEFINING: frozenset[str] = frozenset(
    {
        "layer_height",
        "initial_layer_print_height",
    }
)


def is_preset_defining(key: str) -> bool:
    """Whether this key is the identity of the picked process preset."""
    return key in _PRESET_DEFINING


def is_printer_coupled(key: str) -> bool:
    """Whether carrying this process key across printer models is risky."""
    if key in _PRINTER_COUPLED_EXACT:
        return True
    lowered = key.lower()
    return any(token in lowered for token in _PRINTER_COUPLED_SUBSTRINGS)


def _split_changed_keys(entry: Any) -> list[str]:
    """Parse one ``different_settings_to_system`` entry into its key names."""
    if not isinstance(entry, str):
        return []
    return [part.strip() for part in entry.split(";") if part.strip()]


def extract_design_process_overrides(zip_bytes: bytes) -> list[DesignOverride]:
    """Process settings the 3MF's designer changed away from the system preset.

    Returns an empty list for anything that is not a BambuStudio-style 3MF
    carrying both ``project_settings.config`` and a well-formed
    ``different_settings_to_system`` — including OrcaSlicer files and older
    exports that predate the field. Callers treat empty as "nothing to offer",
    which is the pre-feature behaviour.
    """
    try:
        with zipfile.ZipFile(BytesIO(zip_bytes), "r") as zf:
            if _PROJECT_SETTINGS not in zf.namelist():
                return []
            config = json.loads(zf.read(_PROJECT_SETTINGS).decode("utf-8"))
    except (zipfile.BadZipFile, json.JSONDecodeError, UnicodeDecodeError, OSError, KeyError):
        return []
    return overrides_from_config(config)


def overrides_from_config(config: Any) -> list[DesignOverride]:
    """``extract_design_process_overrides`` on an already-parsed config dict."""
    if not isinstance(config, dict):
        return []

    changed = config.get("different_settings_to_system")
    if not isinstance(changed, list) or not changed:
        return []

    # Sanity-check the layout before trusting index 0. The array should be
    # [process, *filaments, printer]; a file whose length disagrees with its own
    # filament count is one we do not understand, and guessing there could carry
    # printer G-code into the process slot.
    filaments = config.get("filament_settings_id")
    if isinstance(filaments, list) and len(changed) != len(filaments) + 2:
        logger.debug(
            "3MF different_settings_to_system has %d entries for %d filaments "
            "(expected %d) — skipping design-settings carry-over",
            len(changed),
            len(filaments),
            len(filaments) + 2,
        )
        return []

    overrides: list[DesignOverride] = []
    # Index 0 is the process slot — see the layout in the module docstring. The
    # length check above is what earns the right to index it blindly.
    for key in _split_changed_keys(changed[0]):
        if key not in config:
            # Listed as changed but absent from the flattened config — nothing
            # to carry. Seen with keys the slicer renamed between versions.
            continue
        overrides.append(
            DesignOverride(
                key=key,
                value=config[key],
                printer_coupled=is_printer_coupled(key),
                preset_defining=is_preset_defining(key),
            )
        )

    overrides.sort(key=lambda o: o.key)
    return overrides


def apply_design_overrides(process_json: str, overrides: list[DesignOverride], selected_keys: list[str]) -> str:
    """Write the selected designer values into the outgoing process JSON.

    ``selected_keys`` is authoritative — a key the caller did not name is not
    applied even when it is present in ``overrides``. Returns ``process_json``
    unchanged when nothing is selected or the JSON is unparseable, so a bad
    input degrades to a plain profile slice rather than failing it.
    """
    if not selected_keys or not overrides:
        return process_json

    wanted = set(selected_keys)
    by_key = {o.key: o.value for o in overrides if o.key in wanted}
    if not by_key:
        return process_json

    try:
        process_cfg = json.loads(process_json)
    except json.JSONDecodeError:
        return process_json
    if not isinstance(process_cfg, dict):
        return process_json

    process_cfg.update(by_key)
    logger.info("Carrying %d design setting(s) onto the picked process preset: %s", len(by_key), sorted(by_key))
    return json.dumps(process_cfg)


def changed_process_keys(before_json: str, after_json: str) -> list[str]:
    """The keys Bambuddy set on a process JSON between two points (#3497).

    Added keys and keys whose value changed. Empty when either side does not
    parse as a JSON object, so a caller then records nothing rather than a
    guess.
    """
    try:
        before = json.loads(before_json)
        after = json.loads(after_json)
    except json.JSONDecodeError:
        return []
    if not isinstance(before, dict) or not isinstance(after, dict):
        return []
    return sorted(key for key, value in after.items() if key not in before or before[key] != value)


def record_process_changes(zip_bytes: bytes, keys: list[str]) -> bytes:
    """List *keys* as changed from the system process preset in a sliced 3MF (#3497).

    The slicer CLI writes ``different_settings_to_system`` but never fills it,
    so the settings Bambuddy put on the picked preset are in the file without
    being marked. Bambu Studio then opens the project with the stock preset's
    values for them, and a re-slice there drops them.

    Merges into the process entry (index 0) only: keys already listed stay,
    the filament and printer entries are left alone. Returns the bytes
    unchanged when there is nothing to add or the file is not one whose layout
    we understand, the same checks :func:`overrides_from_config` reads it with.
    """
    if not keys:
        return zip_bytes
    out = _record_changed_keys(zip_bytes, {0: keys})
    if out is not zip_bytes:
        logger.info("Recorded %d process setting(s) as changed from the system preset", len(keys))
    return out


def record_filament_changes(zip_bytes: bytes, keys_by_slot: list[list[str]]) -> bytes:
    """List each filament slot's keys as changed from its system preset in a sliced 3MF (#3878).

    The filament side of :func:`record_process_changes`: ``keys_by_slot[i]``
    goes into filament ``i``'s entry (index ``i + 1``), so Bambu Studio opens
    the project with the filament settings the slice used rather than the
    stock preset's. Slots past the file's filament count are ignored.
    """
    wanted = {slot + 1: keys for slot, keys in enumerate(keys_by_slot) if keys}
    if not wanted:
        return zip_bytes
    out = _record_changed_keys(zip_bytes, wanted)
    if out is not zip_bytes:
        logger.info(
            "Recorded filament setting(s) as changed from the system preset: %s",
            {slot: sorted(keys) for slot, keys in wanted.items()},
        )
    return out


def _record_changed_keys(zip_bytes: bytes, keys_by_entry: dict[int, list[str]]) -> bytes:
    """Merge keys into entries of a sliced 3MF's ``different_settings_to_system``.

    ``keys_by_entry`` maps an index of that list (0 = process, 1..N = the
    filaments) to the keys to add there. Keys already listed stay; entries not
    named, and indexes past the filaments, are left alone.
    """
    try:
        with zipfile.ZipFile(BytesIO(zip_bytes), "r") as zin:
            if _PROJECT_SETTINGS not in zin.namelist():
                return zip_bytes
            config = json.loads(zin.read(_PROJECT_SETTINGS).decode("utf-8"))
            if not isinstance(config, dict):
                return zip_bytes
            changed = config.get("different_settings_to_system")
            filaments = config.get("filament_settings_id")
            if not isinstance(changed, list) or not isinstance(filaments, list) or len(changed) != len(filaments) + 2:
                logger.info("Sliced 3MF has no usable different_settings_to_system; setting changes not recorded")
                return zip_bytes
            modified = False
            for entry, keys in keys_by_entry.items():
                # The last entry is the printer's, never one of ours.
                if not 0 <= entry <= len(filaments) or not isinstance(changed[entry], str):
                    continue
                listed = _split_changed_keys(changed[entry])
                merged = sorted(set(listed) | set(keys))
                if merged == sorted(listed):
                    continue
                changed[entry] = ";".join(merged)
                modified = True
            if not modified:
                return zip_bytes
            patched = json.dumps(config, indent=4)

            dst = BytesIO()
            with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
                for item in zin.infolist():
                    if item.filename == _PROJECT_SETTINGS:
                        zout.writestr(item, patched)
                    else:
                        zout.writestr(item, zin.read(item.filename))
    except (zipfile.BadZipFile, json.JSONDecodeError, UnicodeDecodeError, OSError):
        return zip_bytes
    return dst.getvalue()


def _read_3mf_project_config(zip_bytes: bytes | None) -> dict[str, Any] | None:
    if not zip_bytes:
        return None
    try:
        with zipfile.ZipFile(BytesIO(zip_bytes), "r") as zf:
            if _PROJECT_SETTINGS not in zf.namelist():
                return None
            cfg = json.loads(zf.read(_PROJECT_SETTINGS).decode("utf-8"))
            return cfg if isinstance(cfg, dict) else None
    except (zipfile.BadZipFile, json.JSONDecodeError, UnicodeDecodeError, OSError, KeyError):
        return None


def apply_open_frame_process_adhesion_guard(
    process_json: str,
    zip_bytes: bytes,
    *,
    source_model: str | None,
    target_model: str | None,
    declined_keys: set[str] | frozenset[str] = frozenset(),
) -> str:
    """Preserve 0 mm elephant-foot trim when moving an open-frame 3MF onto an enclosed printer.

    Open-frame Bambu presets (A1 / A1 Mini) default ``elefant_foot_compensation``
    to ``0``, so thin-wall line art and delicate cutouts rely on full first-layer
    width without listing the key in ``different_settings_to_system``. Enclosed
    printer presets default to ``0.15 mm`` per side (``0.30 mm`` total undercut),
    which shaves sub-millimetre walls down to single detached threads.
    """
    from backend.app.utils.printer_models import is_open_frame_model

    if not (is_open_frame_model(source_model) and target_model and not is_open_frame_model(target_model)):
        return process_json
    if "elefant_foot_compensation" in declined_keys:
        return process_json

    cfg = _read_3mf_project_config(zip_bytes)
    if not cfg or "elefant_foot_compensation" not in cfg:
        return process_json
    raw_ef = cfg.get("elefant_foot_compensation")
    if isinstance(raw_ef, list):
        raw_ef = raw_ef[0] if raw_ef else None
    try:
        ef_val = float(str(raw_ef).strip())
    except (TypeError, ValueError):
        return process_json
    if abs(ef_val) > 1e-6:
        return process_json

    try:
        process_cfg = json.loads(process_json)
    except json.JSONDecodeError:
        return process_json
    if not isinstance(process_cfg, dict):
        return process_json

    process_cfg["elefant_foot_compensation"] = "0"
    logger.info(
        "Open-frame -> enclosed re-slice (%s -> %s): preserving elefant_foot_compensation=0 from source 3MF",
        source_model,
        target_model,
    )
    return json.dumps(process_cfg)


def _is_pla_slot(profile: dict[str, Any], source_cfg: dict[str, Any] | None, slot_idx: int) -> bool:
    """Return True if the resolved filament profile (or source 3MF slot) is a PLA variant."""
    raw_ft = profile.get("filament_type")
    if isinstance(raw_ft, list) and raw_ft:
        ft = str(raw_ft[0]).strip().upper()
        if ft:
            return ft == "PLA" or ft.startswith("PLA-") or ft.startswith("PLA ")
    elif isinstance(raw_ft, str) and raw_ft.strip():
        ft = raw_ft.strip().upper()
        return ft == "PLA" or ft.startswith("PLA-") or ft.startswith("PLA ")

    for field in ("name", "inherits", "filament_settings_id"):
        raw_name = profile.get(field)
        if isinstance(raw_name, list) and raw_name:
            raw_name = raw_name[0]
        if isinstance(raw_name, str) and raw_name.strip():
            upper = raw_name.upper()
            if "PETG" in upper or "ABS" in upper or "ASA" in upper or "TPU" in upper or "PC" in upper or "PA" in upper:
                return False
            if "PLA" in upper:
                return True

    if source_cfg:
        src_types = source_cfg.get("filament_type")
        if isinstance(src_types, list) and slot_idx < len(src_types):
            sft = str(src_types[slot_idx]).strip().upper()
            return sft == "PLA" or sft.startswith("PLA-") or sft.startswith("PLA ")
    return False


def apply_enclosed_pla_aux_fan_guard(
    filament_jsons: list[str],
    zip_bytes: bytes | None,
    *,
    source_model: str | None,
    target_model: str | None,
    preset_sources: list[str] | None = None,
) -> list[str]:
    """Suppress enclosed-chamber auxiliary side blower on open-frame PLA imports and P2S stock PLA slices.

    Open-frame printers (A1 / A1 Mini) have no chamber-wall auxiliary blower
    (``additional_cooling_fan_speed = 0``), whereas stock enclosed PLA profiles
    blast 70% side wind from layer 2, curling thin PLA line art and destabilising
    small footprints on P2S. Custom ``local`` filament presets keep their user-set
    values unless crossing from an open-frame source whose own aux fan was 0.
    """
    from backend.app.services.filament_setting_overrides import _slot_entries
    from backend.app.utils.printer_models import _canonical_short_key, is_open_frame_model

    open_to_enclosed = bool(
        is_open_frame_model(source_model) and target_model and not is_open_frame_model(target_model)
    )
    is_p2s_target = _canonical_short_key(target_model) == "P2S"
    if not (open_to_enclosed or is_p2s_target):
        return filament_jsons

    source_cfg = _read_3mf_project_config(zip_bytes)
    src_aux_list = source_cfg.get("additional_cooling_fan_speed") if source_cfg else None

    patched: list[str] = []
    changed_slots: list[int] = []
    for idx, raw in enumerate(filament_jsons):
        p_source = preset_sources[idx] if preset_sources and idx < len(preset_sources) else ""
        if p_source == "local" and not open_to_enclosed:
            patched.append(raw)
            continue
        try:
            profile = json.loads(raw)
        except json.JSONDecodeError:
            patched.append(raw)
            continue
        if not isinstance(profile, dict) or not _is_pla_slot(profile, source_cfg, idx):
            patched.append(raw)
            continue

        if open_to_enclosed and isinstance(src_aux_list, list) and idx < len(src_aux_list):
            try:
                if float(str(src_aux_list[idx]).strip().rstrip("%")) > 0.0 and not is_p2s_target:
                    patched.append(raw)
                    continue
            except (TypeError, ValueError):
                pass

        profile["additional_cooling_fan_speed"] = _slot_entries(profile, "additional_cooling_fan_speed", "0")
        changed_slots.append(idx + 1)
        patched.append(json.dumps(profile))

    if changed_slots:
        logger.info(
            "PLA side-blower guard (%s -> %s): set additional_cooling_fan_speed=0%% on slot(s) %s",
            source_model or "model",
            target_model,
            changed_slots,
        )
    return patched
