# MultiTouch — 3-Bank (30-Slot) Multi-Firmware Bootloader & Web Packer for Synthux Touch II
#
# Quick commands:
#   make update       Syncs community-instruments, renders new voices, & rebuilds only changed repos!
#   make serve        Starts local Static Web Packer at http://localhost:8080
#   make bootloader   Compiles the internal-flash MultiTouch Bootloader
#   make rebuild-all  Forces a clean rebuild of bootloader, all voices, and all catalog instruments
#   make pack         Packs Bank A/B/C from the catalog into build/multitouch_pack.bin

PORT ?= 8080

.DEFAULT_GOAL := help

help:
	@echo "MultiTouch Commands:"
	@echo "  make update        Sync upstream community-instruments + incremental firmware & voice build"
	@echo "  make serve         Serve Static Web Packer locally on http://localhost:$(PORT)"
	@echo "  make bootloader    Compile bootloader/ -> web/multitouch_boot.bin"
	@echo "  make voices        Regenerate all 24 kHz spoken voice clips"
	@echo "  make voices-prompt Print ElevenLabs batch prompt for missing voice overrides"
	@echo "  make rebuild-all   Force clean rebuild of bootloader, voices, and all catalog firmwares"
	@echo "  make pack          Build & verify the 3-bank QSPI pack (build/multitouch_pack.bin)"

bootloader:
	$(MAKE) -C bootloader -j8
	cp bootloader/build/multitouch_boot.bin web/multitouch_boot.bin

sync:
	python3 tools/sync_upstream.py

voices:
	python3 tools/generate_voice_clips.py

voices-prompt:
	python3 tools/import_voices.py --prompt --missing

update: bootloader
	python3 tools/sync_upstream.py
	python3 tools/generate_voice_clips.py --missing
	python3 tools/build_catalog.py --update

rebuild-all: bootloader voices
	python3 tools/sync_upstream.py
	python3 tools/build_catalog.py --all

pack:
	python3 tools/pack_cli.py -o build/multitouch_pack.bin

serve:
	@echo "Serving MultiTouch Web Packer at http://localhost:$(PORT) (open in Chrome/Edge for WebUSB)"
	python3 -m http.server $(PORT) --directory web

.PHONY: help bootloader sync voices voices-prompt update rebuild-all pack serve
