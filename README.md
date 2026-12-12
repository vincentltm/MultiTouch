# MultiTouch · 3-Bank Multi-Firmware Bootloader & Web Flasher for Synthux Touch II

**MultiTouch** combines a `Synthux-Academy/community-instruments` project directory (with solo author-release flashing) and an optional **MultiTouch Bootloader** (`~43 KB` in internal flash) that stores up to 30 Touch II firmwares across the **Left Switch** (`Bank A / B / C`) with spoken voice prompts — no firmware source modifications needed.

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

## 3. Repository Structure

* [`common/pack_format.h`](./common/pack_format.h) — Binary `PackHeader` (2,468 B), `SlotEntry`, IEEE CRC-32, and journal helpers.
* [`bootloader/`](./bootloader/) — STM32H750 C++17 `libDaisy` bootloader (`main.cpp`, `usb_dfu_qspi.cpp`, `Makefile`).
* [`tools/instruments_manifest.json`](./tools/instruments_manifest.json) — Official Synthux + synced `community-instruments` definitions.
* [`tools/generate_voice_clips.py`](./tools/generate_voice_clips.py) — Renders normalized 24 kHz mono `.wav` + `.pcm` voice prompts (`edge-tts` `en-US-AvaMultilingualNeural`, with `say`/`espeak-ng` fallbacks).
* [`tools/build_catalog.py`](./tools/build_catalog.py) — Builds MultiTouch-compatible binaries (`BOOT_SRAM` / `RAM_D2` / `BOOT_QSPI`) and fetches untouched upstream author solo releases (`*_solo.bin`), writing `web/catalog/catalog.json`.
* [`tools/pack_cli.py`](./tools/pack_cli.py) — CLI 3-bank QSPI pack builder & verifier (byte-for-byte parity with `web/packer.js`).
* [`web/`](./web/) — Integrated `community-instruments` catalog + WebDFU solo flasher + MultiTouch Bootloader configurator.
* [`.github/workflows/build-catalog.yml`](./.github/workflows/build-catalog.yml) — Automated weekly CI sync, firmware build, and GitHub Pages deploy.

---

## 4. Commands (`make update`, `make pack`, `make serve`)

```bash
make update   # Rebuild bootloader, sync community-instruments, render missing voices, update changed repos + solo releases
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
