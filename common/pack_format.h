#pragma once

#include <cstdint>
#include <cstddef>

namespace tml {

// ============================================================================
// MultiTouch — QSPI Flash Memory Map (8 MB IS25LP064A on Synthux Touch 2)
// ============================================================================
//
// Physical Offset   Memory-Mapped   Size      Purpose
// ---------------   -------------   -------   --------------------------------
// 0x000000..03DFFF  0x90000000      248 KB    Untouched (user PersistentStorage at 0)
// 0x03E000..03EFFF  0x9003E000        4 KB    Bootloader MPR121 Idle Baseline Calibration
// 0x03F000..03FFFF  0x9003F000        4 KB    Active-Slot Wear-Leveled Journal (1024 entries)
// 0x040000..0BFFFF  0x90040000      512 KB    Active BOOT_QSPI XIP Staging Window
// 0x0C0000..7CFFFF  0x900C0000     7232 KB    Contiguous Pack Image (Header + Voices + 3 Banks x 10 Slots)
// 0x7D0000..7FFFFF  0x907D0000      192 KB    Untouched (TouchPlaited 0x7E0000, TouchSpore 0x7F0000, H7 guard)

static constexpr uint32_t kQspiMappedBase      = 0x90000000u;
static constexpr uint32_t kSramExecBase        = 0x24000000u;
static constexpr uint32_t kSramMaxBytes        = 480u * 1024u; // 512K - 32K per STM32H750IB_sram.lds
static constexpr uint32_t kRamD2ExecBase       = 0x30008000u;
static constexpr uint32_t kRamD2MaxBytes       = 256u * 1024u; // 256K executable RAM_D2 (preserves 512K SRAM .bss)

static constexpr uint32_t kCalibOffset         = 0x03E000u;
static constexpr uint32_t kCalibBytes          = 0x001000u;
static constexpr uint32_t kJournalOffset       = 0x03F000u;
static constexpr uint32_t kJournalBytes        = 0x001000u;    // 4 KB sector = 1024 x 4-byte entries

static constexpr uint32_t kQspiStageOffset     = 0x040000u;    // Maps to 0x90040000
static constexpr uint32_t kQspiStageMaxBytes   = 0x080000u;    // 512 KB XIP window

static constexpr uint32_t kPackBaseOffset      = 0x0C0000u;    // Maps to 0x900C0000 (64 KB aligned)
static constexpr uint32_t kPackMaxEndOffset    = 0x7D0000u;    // Leaves top 192 KB untouched
static constexpr uint32_t kPackMaxBytes        = kPackMaxEndOffset - kPackBaseOffset;

static constexpr uint32_t kPackMagic           = 0x324C4D54u;  // Little-endian "TML2"
static constexpr uint16_t kPackVersion         = 2u;           // v2: 3 Banks (Switch A) x 10 Pads = 30 Slots

static constexpr uint8_t  kNumBanks            = 3u;           // Switch A: Up=Bank 1, Center=Bank 2, Down=Bank 3
static constexpr uint8_t  kPadsPerBank         = 10u;          // Pads P00..P09 (P10, P11 = menu/control)
static constexpr uint8_t  kNumSlots            = kNumBanks * kPadsPerBank; // 30 total slots

// Audio format stored in pack: 24,000 Hz mono 16-bit signed PCM (upsampled 2x to 48 kHz in bootloader)
static constexpr uint32_t kAudioSampleRate     = 24000u;

// SlotEntry::flags bitmask
static constexpr uint32_t kSlotFlagOccupied    = (1u << 0);
static constexpr uint32_t kSlotFlagQspiXip     = (1u << 1);    // 0 = BOOT_SRAM/RAM_D2, 1 = BOOT_QSPI (0x90040000)

struct __attribute__((packed)) AudioSlice {
    uint32_t offset;   // QSPI physical offset from 0x000000 (0 if none)
    uint32_t samples;  // Number of int16_t samples at 24 kHz (byte length = samples * 2)
};
static_assert(sizeof(AudioSlice) == 8, "AudioSlice must be 8 bytes");

struct __attribute__((packed)) SlotEntry {
    uint32_t   flags;        // kSlotFlagOccupied | kSlotFlagQspiXip
    uint32_t   fw_offset;    // QSPI physical offset from 0x000000 (4-byte aligned)
    uint32_t   fw_size;      // Firmware size in bytes
    uint32_t   fw_crc32;     // IEEE 802.3 CRC-32 of firmware bytes
    AudioSlice spoken_name;  // Prerecorded spoken instrument name (24 kHz int16 PCM)
    char       id[24];       // Null-terminated slug (e.g. "touchbass")
    char       name[32];     // Null-terminated display name (e.g. "TouchBass")
};
static_assert(sizeof(SlotEntry) == 80, "SlotEntry must be 80 bytes");

struct __attribute__((packed)) PackHeader {
    uint32_t   magic;                      // kPackMagic ("TML2" = 0x324C4D54)
    uint16_t   version;                    // kPackVersion (2)
    uint8_t    bank_count;                 // Always 3 (Switch A: Up / Center / Down)
    uint8_t    pads_per_bank;              // Always 10 (P00..P09)
    uint8_t    default_slot;               // Initial active global slot index (0..29 = bank*10 + pad)
    uint8_t    reserved0[3];               // Alignment padding
    uint32_t   pack_id;                    // Unique CRC32/hash of pack build (binds journal entries)
    uint32_t   total_bytes;                // Total contiguous pack size starting at kPackBaseOffset
    AudioSlice prompt_menu;                // Spoken "Select instrument" clip
    AudioSlice prompt_dfu;                 // Spoken "Update mode" clip
    AudioSlice prompt_banks[kNumBanks];    // Spoken "Bank 1", "Bank 2", "Bank 3" clips
    uint8_t    reserved[4];                // Pads header prefix to exact 64 bytes
    SlotEntry  slots[kNumSlots];           // 30 x 80 = 2400 bytes (slot = bank * 10 + pad)
    uint32_t   header_crc32;               // CRC-32 of bytes [0 .. sizeof(PackHeader) - 5]
};
static_assert(offsetof(PackHeader, slots) == 64, "PackHeader slots must begin at offset 64");
static_assert(sizeof(PackHeader) == 2468, "PackHeader must be 2468 bytes");

// ============================================================================
// Wear-Leveled Active-Slot Journal Entry (at 0x03F000, 1024 x 4-byte words)
// ============================================================================
inline constexpr uint32_t MakeJournalWord(uint32_t pack_id, uint8_t slot) {
    uint16_t tag = static_cast<uint16_t>(pack_id & 0xFFFFu);
    if (tag == 0xFFFFu) tag = 0xFFFEu;
    uint8_t chk = static_cast<uint8_t>(0xA5u ^ slot);
    return (static_cast<uint32_t>(tag) << 16) | (static_cast<uint32_t>(chk) << 8) | slot;
}

inline constexpr bool ParseJournalWord(uint32_t word, uint32_t pack_id, uint8_t& out_slot) {
    if (word == 0xFFFFFFFFu || word == 0x00000000u) return false;
    uint16_t expected_tag = static_cast<uint16_t>(pack_id & 0xFFFFu);
    if (expected_tag == 0xFFFFu) expected_tag = 0xFFFEu;
    uint16_t tag  = static_cast<uint16_t>(word >> 16);
    uint8_t  chk  = static_cast<uint8_t>((word >> 8) & 0xFFu);
    uint8_t  slot = static_cast<uint8_t>(word & 0xFFu);
    if (tag != expected_tag) return false;
    if (slot >= kNumSlots) return false;
    if (chk != static_cast<uint8_t>(0xA5u ^ slot)) return false;
    out_slot = slot;
    return true;
}

// ============================================================================
// Standard IEEE 802.3 CRC-32 (compact nibble-table, small flash footprint)
// ============================================================================
inline uint32_t Crc32(const void* data, size_t length, uint32_t crc = 0u) {
    static constexpr uint32_t kTable[16] = {
        0x00000000u, 0x1DB71064u, 0x3B6E20C8u, 0x26D930ACu,
        0x76DC4190u, 0x6B6B51F4u, 0x4DB26158u, 0x5005713Cu,
        0xEDB88320u, 0xF00F9344u, 0xD6D6A3E8u, 0xCB61B38Cu,
        0x9B64C2B0u, 0x86D3D2D4u, 0xA00AE278u, 0xBDBDF21Cu
    };
    const uint8_t* p = static_cast<const uint8_t*>(data);
    uint32_t c = ~crc;
    for (size_t i = 0; i < length; ++i) {
        c = kTable[(c ^ p[i]) & 0x0Fu] ^ (c >> 4);
        c = kTable[(c ^ (p[i] >> 4)) & 0x0Fu] ^ (c >> 4);
    }
    return ~c;
}

} // namespace tml
