# MultiTouch · 3-Bank Multi-Firmware Bootloader & Web Flasher for Synthux Touch II

**Web Configurator & Asset Feed:** [vincentltm.github.io/MultiTouch](https://vincentltm.github.io/MultiTouch/) · **Community Projects:** [vincentltm.github.io/community-instruments](https://vincentltm.github.io/community-instruments/)

**MultiTouch** is a standalone **MultiTouch Bootloader** (`~43 KB` in internal flash), QSPI pack builder, and public asset feed (`catalog.json`, MultiTouch-compatible `.bin`s, spoken voice `.pcm`s, and `multitouch_boot.bin`) that lets Synthux Touch II run up to 30 firmwares across the **Left Switch** (`Bank A / B / C`) with spoken voice prompts — no firmware source modifications needed.

---

## 1. Hardware Controls (MultiTouch Bootloader v2.2)

| Context | Gesture | Action |
| :--- | :--- | :--- |
| **Power-On / Reset** | Normal | Boots your last-selected instrument in ~5 ms (independent of switch position) |
| **Power-On / Reset** | Hold **`P10 + P11`** (during Reset or within 1s LED cue) | Opens the **Voice Menu** (*"Select instrument"*, then speaks current active firmware) |
| **In Voice Menu** | Flip **Left Switch** (`Up / Center / Down`) | Selects **Bank A (Official) / Bank B (Residency) / Bank C (Community)** |
| **In Voice Menu** | Tap **`P00` – `P09`** | Previews and speaks the instrument assigned to that pad (center row `P03..P07` fills first) |
| **In Voice Menu** | Tap **`P11`** *(or hold slot pad 1.3s)* | Announces the instrument, saves it to the QSPI journal, and reboots into it |
| **In Voice Menu (USB)** | Automatic (or hold **`P10`** 1.8s) | USB DFU (`0483:df11`, `MULTITOUCH-2`) is live in the voice menu for **Connect** / **Install Firmwares** |
| **In DFU Mode** | Tap **`P11`** | Exits DFU Mode back into the active instrument |

---

## 2. QSPI Flash Memory Map (8 MB `IS25LP064A` on Synthux Touch II)

| Physical Offset | Mapped Address | Size | Purpose |
| :--- | :--- | :--- | :--- |
| *(Internal Flash)* | `0x08000000` | `128 KB` | **`multitouch_boot.bin`** (`~43 KB` used) |
| `0x000000`–`0x03DFFF` | `0x90000000` | `248 KB` | **Untouched** (safe for user `PersistentStorage` at offset `0`) |
| `0x03E000`–`0x03EFFF` | `0x9003E000` | `4 KB` | **MPR121 Idle Calibration & Bootloader Version Stamp** |
| `0x03F000`–`0x03FFFF` | `0x9003F000` | `4 KB` | **Wear-Leveled Active-Slot Journal** (1,024 switches per sector erase) |
| `0x040000`–`0x0BFFFF` | `0x90040000` | `512 KB` | **Active `BOOT_QSPI` XIP Staging Window** |
| `0x0C0000`–`0x7CFFFF` | `0x900C0000` | `7,232 KB` | **Contiguous 3-Bank Pack Image** (`PackHeader` + 24 kHz voice clips + up to 30 firmwares) |
| `0x7D0000`–`0x7FFFFF` | `0x907D0000` | `192 KB` | **Untouched** (`TouchPlaited` journal at `0x7E0000`, `TouchSpore` at `0x7F0000`, STM32H7 prefetch guard) |

---

## 3. Preparing & Adapting Firmwares for MultiTouch

MultiTouch keeps upstream firmware source code untouched — compatibility is purely a build/linker target difference.

### Why Standard `.bin` Releases Don't Run Inside MultiTouch

- Standard solo firmware `.bin` releases are linked with `APP_TYPE=BOOT_NONE` at `0x08000000` (internal flash). Inside MultiTouch, internal flash holds the bootloader, so slots must be built for RAM or QSPI XIP.
- Use untouched upstream `.bin` files for **Solo flash**, and compile for **MultiTouch** using one of the targets below (all accepted by `tools/pack_cli.py` and **Load custom `.bin`** in the web UI).

### Compatible Build Targets (No Source Edits Needed)

| Target | Entry Address | Size Limit | When to Use | How to Build |
| :--- | :--- | :--- | :--- | :--- |
| **AXI SRAM (`BOOT_SRAM`)** | `0x2400xxxx` | `480 KB`–`512 KB` | Default for most Touch II firmwares | `make APP_TYPE=BOOT_SRAM` *(or `LDSCRIPT=alt_sram.lds` if included, e.g. `TouchBloop` / `TouchFX`)* |
| **RAM_D2 (`tml_boot_ramd2.lds`)** | `0x30008xxx` | `256 KB` code | Stock `BOOT_SRAM` overflows `128 KB` DTCMRAM (`.bss` stays in full `512 KB` AXI SRAM) | `make APP_TYPE=BOOT_SRAM LDSCRIPT=/path/to/tools/tml_boot_ramd2.lds` |
| **QSPI XIP (`BOOT_QSPI`)** | `0x9004xxxx` | `512 KB` | Large firmwares, heavy assets, or projects exceeding SRAM | `make APP_TYPE=BOOT_QSPI` |

### QSPI Safety Rules (for Firmware Authors)

- **Standard `PersistentStorage` at offset `0`** (`0x000000`–`0x03DFFF`, `248 KB`) and top scratch space (`0x7D0000`–`0x7FFFFF`) are untouched — existing preset saving at offset `0` works without affecting the pack.
- Avoid custom QSPI erases/writes in `0x03E000`–`0x7CFFFF`, which hold calibration, the active-slot journal, `BOOT_QSPI` staging, and the pack itself.

### Adding or Adjusting an Entry in [`tools/instruments_manifest.json`](./tools/instruments_manifest.json)

- **`build.kind`**:
  - `make_sram`: builds with `APP_TYPE=BOOT_SRAM` and automatically retries with [`tools/tml_boot_ramd2.lds`](./tools/tml_boot_ramd2.lds) if DTCMRAM overflows.
  - `make_qspi`: builds with `APP_TYPE=BOOT_QSPI` (checked against the `512 KB` window).
  - `make_sram_itcm`: builds with `APP_TYPE=BOOT_SRAM` and a custom repo script (`build.ldscript`, e.g. [`tools/texture_machine_sram.lds`](./tools/texture_machine_sram.lds)).
  - `prebuilt_qspi` / `external_platform`: uses an upstream prebuilt QSPI binary (`binary_url`) or marks card-only entries (`external_platform`) outside the pack.
- **Optional build overrides**: `subdir` (Makefile directory), `make_vars` (e.g. `{"LDSCRIPT": "alt_sram.lds"}`), `use_local_libs: true` (clone & build the repo's own `lib/libDaisy` + `lib/DaisySP` submodules instead of shared libs), `submodules`, and `depends_on`.

---

## 4. Repository Structure

* [`common/pack_format.h`](./common/pack_format.h) — Binary `PackHeader` (2,468 B), `SlotEntry`, IEEE CRC-32, and journal helpers.
* [`bootloader/`](./bootloader/) — STM32H750 C++17 `libDaisy` bootloader (`main.cpp`, `usb_dfu_qspi.cpp`, `Makefile`).
* [`tools/instruments_manifest.json`](./tools/instruments_manifest.json) — Official Synthux + synced `community-instruments` definitions.
* [`tools/generate_voice_clips.py`](./tools/generate_voice_clips.py) — Renders normalized 24 kHz mono `.wav` + `.pcm` voice prompts (`edge-tts` `en-US-AvaMultilingualNeural`, with `say`/`espeak-ng` fallbacks).
* [`tools/build_catalog.py`](./tools/build_catalog.py) — Builds MultiTouch-compatible binaries (`BOOT_SRAM` / `RAM_D2` / `BOOT_QSPI`) into `web/catalog/firmware/` and emits `web/catalog/catalog.json` (CORS-served on Pages for `community-instruments`; pass `--fetch-solo` optionally).
* [`tools/pack_cli.py`](./tools/pack_cli.py) — CLI 3-bank QSPI pack builder & verifier (byte-for-byte parity with `web/packer.js`).
* [`web/`](./web/) — Standalone MultiTouch Bootloader WebUSB configurator & static asset feed (`catalog/catalog.json`, `multitouch_boot.bin`, compiled binaries, and voice clips).
* [`.github/workflows/build-catalog.yml`](./.github/workflows/build-catalog.yml) — Deploys `web/` on push and runs weekly `sync_upstream.py` + `build_catalog.py --update`.

---

## 5. Commands (`make update`, `make pack`, `make serve`)

```bash
make update   # Rebuild bootloader, sync community-instruments, render missing voices, and rebuild changed repos
make pack     # Pack Bank A/B/C into build/multitouch_pack.bin & verify
make serve    # Serve web/ locally on http://localhost:8080 (open in Chrome/Edge for WebUSB)
```

### Flashing via `dfu-util` (Terminal Alternative)

```bash
# Step 1 (once, in ST ROM DFU mode: hold Daisy BOOT + tap RESET):
dfu-util -a 0 -s 0x08000000:leave -D web/multitouch_boot.bin -d ,0483:df11

# Step 2 (reboots straight into Update Mode after Step 1, or hold P10 + P11 on Reset):
make pack
dfu-util -a 0 -s 0x900C0000:leave -D build/multitouch_pack.bin -d ,0483:df11
```
