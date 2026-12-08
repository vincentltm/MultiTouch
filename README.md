# MultiTouch · 3-Bank (30-Slot) Multi-Loader & Web Packer for Synthux Touch 2

**MultiTouch** is a zero-modification multi-firmware bootloader (`41.7 KB` in internal flash) and `community-instruments`-styled Static Web Packer for the **Synthux Touch 2** (Daisy Seed).

Hold **`P10 + P11`** across Reset to open an eyes-free **Spoken Boot Menu**: flip **Switch A** (*Up / Center / Down*) to select **Bank 1, Bank 2, or Bank 3** (30 slots total — enough to hold all 19 official & community Touch 2 instruments at once with 11 slots to spare!), tap **`P00`–`P09`** to hear each slot's prerecorded spoken name, tap **`P11` (Top-Right)** to boot it, or hold **`P10` (Top-Left)** for 2 seconds to enter USB QSPI Update Mode.

---

## 1. Hardware Controls

| Context | Gesture | Action |
| :--- | :--- | :--- |
| **Power-On / Reset** | Normal (no combo) | Boots last-selected instrument in ~5 ms (independent of Switch A/B position) |
| **Power-On / Reset** | Hold **`P10 + P11`** | Enters **Spoken Boot Menu** (*"Select instrument"*) |
| **In Boot Menu** | Flip **Switch A** (`Up / Center / Down`) | Selects **Bank 1 / Bank 2 / Bank 3** (`3 × 10 = 30 slots`) and speaks *"Bank 1–3"* |
| **In Boot Menu** | Tap **`P00` – `P09`** | Selects slot in active bank and speaks its prerecorded instrument name |
| **In Boot Menu** | Tap **`P11`** *(or hold slot pad 1.3s)* | Saves slot (`0..29`) to wear-leveled QSPI journal & reboots cleanly into instrument |
| **In Boot Menu** | Hold **`P10`** (1.8s) | Speaks *"Update mode"* and enters **USB QSPI DFU Mode** (`0483:df11`) |
| **In DFU Mode** | Tap **`P11`** | Exits DFU Mode back to the active instrument |

---

## 2. QSPI Flash Memory Map (8 MB `IS25LP064A`)

Designed so **all 19 official & community Touch 2 instruments** coexist without clobbering any firmware's preset/calibration storage:

| Physical Offset | Mapped Address | Size | Purpose |
| :--- | :--- | :--- | :--- |
| *(Internal Flash)* | `0x08000000` | `128 KB` | **`multitouch_boot.bin`** (`40.4 KB` used) |
| `0x000000`–`0x03EFFF` | `0x90000000` | `252 KB` | **Untouched** (safe for user `PersistentStorage` at offset `0`) |
| `0x03F000`–`0x03FFFF` | `0x9003F000` | `4 KB` | **Wear-Leveled Active-Slot Journal** (1,024 switches per sector erase) |
| `0x040000`–`0x0BFFFF` | `0x90040000` | `512 KB` | **Active `BOOT_QSPI` XIP Staging Window** (`Terrarium`, `TribalTouch`, `TouchPlaited`) |
| `0x0C0000`–`0x7CFFFF` | `0x900C0000` | `7,232 KB` | **Contiguous Pack Image** (`PackHeader` + 24 kHz voice clips + up to 10 firmwares) |
| `0x7D0000`–`0x7FFFFF` | `0x907D0000` | `192 KB` | **Untouched** (`TouchPlaited` journal at `0x7E0000`, `TouchSpore` at `0x7F0000`, STM32H7 QSPI prefetch guard) |

---

## 3. Repository Structure

* [`common/pack_format.h`](./common/pack_format.h) — Shared binary struct definitions (`PackHeader`, `SlotEntry`, IEEE CRC-32, journal encoding).
* [`bootloader/`](./bootloader/) — STM32H750 C++17 `libDaisy` bootloader (`main.cpp`, `usb_dfu_qspi.cpp`, `Makefile`).
* [`tools/instruments_manifest.json`](./tools/instruments_manifest.json) — All 19 official + `community-instruments` Touch 2 definitions.
* [`tools/generate_voice_clips.py`](./tools/generate_voice_clips.py) — Renders normalized 24 kHz 16-bit mono `.wav` + `.pcm` spoken names.
* [`tools/build_catalog.py`](./tools/build_catalog.py) — Clones & compiles `BOOT_SRAM` / `BOOT_QSPI` firmwares and writes `web/catalog/catalog.json`.
* [`tools/pack_cli.py`](./tools/pack_cli.py) — Command-line 10-slot QSPI pack builder & binary verifier.
* [`web/`](./web/) — Static Web Packer UI with interactive Touch 2 pad layout, voice auditioning, custom `.bin`/`.wav` drop-in, and 2-step WebUSB DFU flashing.
* [`.github/workflows/build-catalog.yml`](./.github/workflows/build-catalog.yml) — Automated GitHub Actions build + GitHub Pages deployment.

---

## 4. Easy Updates (`make update`)

Whenever new Touch 2 projects are added to [`Synthux-Academy/community-instruments`](https://github.com/Synthux-Academy/community-instruments) or authors push updates to existing repositories, run **one command**:

```bash
make update
```

What `make update` does automatically:
1. **Rebuilds `multitouch_boot.bin`** if any bootloader source changed.
2. **Syncs [`tools/instruments_manifest.json`](./tools/instruments_manifest.json)** against the live `Synthux-Academy/community-instruments` GitHub API (auto-detecting the Makefile / prebuilt `.bin` setup for any brand-new community submission while preserving custom pronunciations & official Synthux entries).
3. **Renders missing 24 kHz spoken voice clips** (`--missing` skips existing clips).
4. **Checks every repo's live `HEAD` commit SHA via `git ls-remote`** against `web/catalog/build_state.json` — skipping unchanged instruments in `< 0.3s` and recompiling only newly added or updated repositories!

*(On GitHub Pages, [`.github/workflows/build-catalog.yml`](./.github/workflows/build-catalog.yml) also runs this sync automatically every Monday morning via cron, or on demand via the **Run workflow** button.)*

### Local Server & CLI Flashing

```bash
# Serve the Static Web Packer locally (open http://localhost:8080 in Chrome/Edge for WebUSB)
make serve
```

### Flashing via `dfu-util` (Terminal Alternative)

```bash
# Step 1 (once, in ST ROM DFU mode: hold Daisy BOOT + tap RESET):
dfu-util -a 0 -s 0x08000000:leave -D web/multitouch_boot.bin -d ,0483:df11

# Step 2 (pack 10 slots via CLI & flash to QSPI at 0x900C0000):
make pack
dfu-util -a 0 -s 0x900C0000:leave -D build/multitouch_pack.bin -d ,0483:df11
```
