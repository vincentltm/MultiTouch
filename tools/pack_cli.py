#!/usr/bin/env python3
"""
CLI QSPI 3-Bank (30-Slot) Pack Builder & Verifier for MultiTouch (Synthux Touch 2).
Matches `common/pack_format.h` (v2) and `web/packer.js` byte-for-byte.

Flashes to QSPI offset 0x0C0000 (memory-mapped address 0x900C0000):
  dfu-util -a 0 -s 0x900C0000:leave -D multitouch_pack.bin -d ,0483:df11
"""
import argparse
import json
import struct
import zlib
from pathlib import Path

PACK_BASE_OFFSET = 0x0C0000
PACK_MAX_END_OFFSET = 0x7D0000
SRAM_MAX_BYTES = 480 * 1024
RAM_D2_MAX_BYTES = 256 * 1024
QSPI_STAGE_MAX_BYTES = 512 * 1024

PACK_MAGIC = 0x324C4D54  # "TML2"
PACK_VERSION = 2
NUM_BANKS = 3            # Switch A: Up=Bank 1, Center=Bank 2, Down=Bank 3
PADS_PER_BANK = 10       # P00..P09
NUM_SLOTS = NUM_BANKS * PADS_PER_BANK  # 30 slots
# Fill order: Middle row (P03..P07) -> Bottom row (P08..P09) -> Top row (P00, P01/RST second-last, P02)
PAD_FILL_ORDER = [3, 4, 5, 6, 7, 8, 9, 0, 1, 2]

SLOT_FLAG_OCCUPIED = 1 << 0
SLOT_FLAG_QSPI_XIP = 1 << 1

HEADER_PREFIX_SIZE = 64
SLOT_SIZE = 80
HEADER_SIZE = HEADER_PREFIX_SIZE + NUM_SLOTS * SLOT_SIZE + 4  # 2,468 bytes


def detect_fw_kind(data: bytes) -> str:
    if len(data) < 8:
        raise ValueError("Firmware binary too short (< 8 bytes)")
    sp, reset = struct.unpack("<II", data[:8])
    if (reset & 1) == 0:
        raise ValueError(f"Invalid Thumb Reset_Handler (even address 0x{reset:08X})")
    if 0x24000000 <= reset < 0x24080000:
        if len(data) > SRAM_MAX_BYTES:
            raise ValueError(f"BOOT_SRAM image exceeds 480 KB ({len(data)} bytes)")
        return "sram"
    if 0x30008000 <= reset < 0x30048000:
        if len(data) > RAM_D2_MAX_BYTES:
            raise ValueError(f"RAM_D2 image exceeds 256 KB ({len(data)} bytes)")
        return "sram"
    if 0x90040000 <= reset < 0x90800000:
        if len(data) > QSPI_STAGE_MAX_BYTES:
            raise ValueError(f"BOOT_QSPI image exceeds 512 KB staging window ({len(data)} bytes)")
        return "qspi"
    if 0x08000000 <= reset < 0x08020000:
        raise ValueError(
            f"Firmware is linked for internal flash (0x{reset:08X}, BOOT_NONE). "
            "Rebuild with `make APP_TYPE=BOOT_SRAM`."
        )
    raise ValueError(f"Unrecognized Reset_Handler address 0x{reset:08X}")


def build_pack_image(
    slots: list[dict | None],
    default_slot: int = 0,
    prompt_menu_pcm: bytes = b"",
    prompt_dfu_pcm: bytes = b"",
    prompt_banks_pcm: list[bytes] | None = None,
) -> bytes:
    assert len(slots) == NUM_SLOTS
    bank_clips = list(prompt_banks_pcm or [])
    while len(bank_clips) < NUM_BANKS:
        bank_clips.append(b"")

    payload = bytearray()

    def append_blob(blob: bytes) -> int:
        if not blob:
            return 0
        while len(payload) % 4 != 0:
            payload.append(0xFF)
        off = PACK_BASE_OFFSET + HEADER_SIZE + len(payload)
        payload.extend(blob)
        return off

    pm_off = append_blob(prompt_menu_pcm)
    pm_samples = len(prompt_menu_pcm) // 2

    pd_off = append_blob(prompt_dfu_pcm)
    pd_samples = len(prompt_dfu_pcm) // 2

    bank_slices = []
    for b_idx in range(NUM_BANKS):
        bpcm = bank_clips[b_idx]
        boff = append_blob(bpcm)
        bsamp = len(bpcm) // 2
        bank_slices.extend([boff, bsamp])

    slot_bytes = bytearray()
    crc_seed = bytearray()

    for idx in range(NUM_SLOTS):
        s = slots[idx]
        if not s or not s.get("fw_bytes"):
            slot_bytes.extend(b"\x00" * SLOT_SIZE)
            continue

        fw = s["fw_bytes"]
        kind = detect_fw_kind(fw)
        flags = SLOT_FLAG_OCCUPIED | (SLOT_FLAG_QSPI_XIP if kind == "qspi" else 0)
        fw_crc = zlib.crc32(fw) & 0xFFFFFFFF

        pcm = s.get("voice_pcm", b"")
        aud_off = append_blob(pcm) if pcm else 0
        aud_samples = len(pcm) // 2

        fw_off = append_blob(fw)

        slug_b = s.get("id", f"slot{idx}").encode("utf-8")[:23].ljust(24, b"\x00")
        name_b = s.get("name", f"Slot {idx}").encode("utf-8")[:31].ljust(32, b"\x00")

        entry = struct.pack(
            "<IIIIII24s32s",
            flags,
            fw_off,
            len(fw),
            fw_crc,
            aud_off,
            aud_samples,
            slug_b,
            name_b,
        )
        assert len(entry) == SLOT_SIZE
        slot_bytes.extend(entry)
        crc_seed.extend(struct.pack("<BI", idx, fw_crc))

    while len(payload) % 4 != 0:
        payload.append(0xFF)

    total_bytes = HEADER_SIZE + len(payload)
    if PACK_BASE_OFFSET + total_bytes > PACK_MAX_END_OFFSET:
        raise ValueError(f"Pack exceeds safe QSPI capacity ({total_bytes} bytes)")

    pack_id = zlib.crc32(bytes(crc_seed) + struct.pack("<I", total_bytes)) & 0xFFFFFFFF

    prefix = struct.pack(
        "<IHBBB3sIIIIII6I4s",
        PACK_MAGIC,
        PACK_VERSION,
        NUM_BANKS,
        PADS_PER_BANK,
        default_slot & 0xFF,
        b"\x00" * 3,
        pack_id,
        total_bytes,
        pm_off,
        pm_samples,
        pd_off,
        pd_samples,
        *bank_slices,
        b"\x00" * 4,
    )
    assert len(prefix) == HEADER_PREFIX_SIZE

    header_wo_crc = prefix + bytes(slot_bytes)
    assert len(header_wo_crc) == HEADER_SIZE - 4
    header_crc = zlib.crc32(header_wo_crc) & 0xFFFFFFFF
    full_image = header_wo_crc + struct.pack("<I", header_crc) + bytes(payload)
    assert len(full_image) == total_bytes
    return full_image


def verify_pack_image(image: bytes) -> dict:
    if len(image) < HEADER_SIZE:
        raise ValueError(f"Image smaller than PackHeader ({HEADER_SIZE} bytes)")
    hdr_wo_crc = image[: HEADER_SIZE - 4]
    (expected_crc,) = struct.unpack("<I", image[HEADER_SIZE - 4 : HEADER_SIZE])
    actual_crc = zlib.crc32(hdr_wo_crc) & 0xFFFFFFFF
    if actual_crc != expected_crc:
        raise ValueError(f"Header CRC32 mismatch: 0x{actual_crc:08X} != 0x{expected_crc:08X}")

    magic, ver, banks, pads, def_slot, _, pack_id, total_bytes = struct.unpack("<IHBBB3sII", image[:20])
    if magic != PACK_MAGIC or ver != PACK_VERSION or banks != NUM_BANKS or pads != PADS_PER_BANK:
        raise ValueError("Invalid MultiTouch v2 pack header fields")
    if total_bytes != len(image):
        raise ValueError(f"Total bytes mismatch: header={total_bytes}, actual={len(image)}")

    parsed_slots = []
    for i in range(NUM_SLOTS):
        base = HEADER_PREFIX_SIZE + i * SLOT_SIZE
        flags, fw_off, fw_sz, fw_crc, aud_off, aud_samp, slug_b, name_b = struct.unpack(
            "<IIIIII24s32s", image[base : base + SLOT_SIZE]
        )
        if flags & SLOT_FLAG_OCCUPIED:
            rel_off = fw_off - PACK_BASE_OFFSET
            fw_slice = image[rel_off : rel_off + fw_sz]
            calc_crc = zlib.crc32(fw_slice) & 0xFFFFFFFF
            if calc_crc != fw_crc:
                raise ValueError(f"Slot {i} firmware CRC mismatch")
            parsed_slots.append({
                "slot": i,
                "bank": (i // PADS_PER_BANK) + 1,
                "pad": f"P0{i % PADS_PER_BANK}",
                "id": slug_b.split(b"\x00", 1)[0].decode(),
                "name": name_b.split(b"\x00", 1)[0].decode(),
                "mode": "BOOT_QSPI" if (flags & SLOT_FLAG_QSPI_XIP) else "BOOT_SRAM",
                "fw_kb": round(fw_sz / 1024, 1),
                "voice_sec": round(aud_samp / 24000, 2),
            })
    return {
        "pack_id": f"0x{pack_id:08X}",
        "banks": banks,
        "total_kb": round(total_bytes / 1024, 1),
        "default_slot": def_slot,
        "occupied_count": len(parsed_slots),
        "occupied_slots": parsed_slots,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--verify", help="Verify an existing pack .bin image")
    ap.add_argument("--catalog", default="web/catalog/catalog.json")
    ap.add_argument("--slots", default="", help="Comma-separated up to 30 instrument IDs (default: all ready instruments)")
    ap.add_argument("--default-slot", type=int, default=-1)
    ap.add_argument("-o", "--out", default="build/multitouch_pack.bin")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    if args.verify:
        info = verify_pack_image(Path(args.verify).read_bytes())
        print(json.dumps(info, indent=2))
        return

    cat = json.loads((root / args.catalog).read_text())
    web_dir = (root / args.catalog).parent.parent
    by_id = {e["id"]: e for e in cat["instruments"]}

    if args.slots:
        chosen = [s.strip() for s in args.slots.split(",")][:NUM_SLOTS]
        while len(chosen) < NUM_SLOTS:
            chosen.append("")
    else:
        # Bank 1 (0..9): Official | Bank 2 (10..19): Community | Bank 3 (20..29): Residency
        # Within each bank, fill starting on the middle row (P03..P07) with P01 (RST) second-last.
        chosen = [""] * NUM_SLOTS
        bank_cols = [("official", 0), ("community", 10), ("residency", 20)]
        for col_name, base_idx in bank_cols:
            col_ready = [e["id"] for e in cat["instruments"] if e.get("firmware_ready") and e.get("collection") == col_name]
            for offset, cid in enumerate(col_ready[:PADS_PER_BANK]):
                chosen[base_idx + PAD_FILL_ORDER[offset]] = cid

    default_slot = args.default_slot
    if default_slot < 0:
        default_slot = next((i for i, cid in enumerate(chosen) if cid), 0)

    slots_input = []
    for idx in range(NUM_SLOTS):
        cid = chosen[idx]
        if not cid:
            slots_input.append(None)
            continue
        meta = by_id[cid]
        if not meta.get("firmware_ready"):
            raise RuntimeError(f"Instrument {cid!r} has no built binary in catalog yet.")
        fw_bytes = (web_dir / meta["firmware_bin"]).read_bytes()
        pcm_bytes = (web_dir / meta["voice_pcm"]).read_bytes() if meta.get("voice_pcm") else b""
        slots_input.append({
            "id": meta["id"],
            "name": meta["name"],
            "fw_bytes": fw_bytes,
            "voice_pcm": pcm_bytes,
        })

    prompts = cat.get("prompts", {})
    pm_bytes = (web_dir / prompts["menu"]["pcm"]).read_bytes() if prompts.get("menu", {}).get("pcm") else b""
    pd_bytes = (web_dir / prompts["dfu"]["pcm"]).read_bytes() if prompts.get("dfu", {}).get("pcm") else b""
    bank_bytes = []
    for b in range(1, NUM_BANKS + 1):
        key = f"bank{b}"
        bank_bytes.append((web_dir / prompts[key]["pcm"]).read_bytes() if prompts.get(key, {}).get("pcm") else b"")

    img = build_pack_image(
        slots_input,
        default_slot=default_slot,
        prompt_menu_pcm=pm_bytes,
        prompt_dfu_pcm=pd_bytes,
        prompt_banks_pcm=bank_bytes,
    )
    out_p = root / args.out
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_bytes(img)
    summary = verify_pack_image(img)
    print(f"Packed {out_p} ({len(img) / 1024:.1f} KB @ 0x900C0000, {summary['occupied_count']}/30 slots occupied):")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
