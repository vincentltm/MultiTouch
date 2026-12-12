#include "daisy_seed.h"
#include "../common/pack_format.h"
#include "usb_dfu_qspi.h"

#include <stm32h7xx_hal.h>
#include <algorithm>
#include <cmath>
#include <cstring>

using namespace daisy;

// Defined in libDaisy src/sys/system.cpp in .backup_sram
namespace daisy {
extern volatile System::BootInfo boot_info;
}

namespace {

// ============================================================================
// Backup SRAM Two-Stage Handoff (Guarantees 100% Pristine Hardware on Jump)
// ============================================================================
struct BootScratch {
    uint32_t magic;
    uint8_t  slot;
    uint8_t  pad[3];
    uint32_t check;
};

constexpr uint32_t kScratchMagicBoot = 0x424F4F54u; // "BOOT"
constexpr uint32_t kScratchMagicDfu  = 0x44465521u; // "DFU!"

volatile BootScratch __attribute__((section(".backup_sram"))) g_scratch;

void WriteScratch(uint32_t magic, uint8_t slot) {
    g_scratch.magic = magic;
    g_scratch.slot  = slot;
    g_scratch.check = magic ^ (0xA55A0000u | slot);
    __DSB();
}

bool ConsumeScratch(uint32_t& out_magic, uint8_t& out_slot) {
    uint32_t m = g_scratch.magic;
    uint8_t  s = g_scratch.slot;
    uint32_t c = g_scratch.check;
    if ((m == kScratchMagicBoot || m == kScratchMagicDfu) &&
        c == (m ^ (0xA55A0000u | s))) {
        g_scratch.magic = 0;
        g_scratch.check = 0;
        __DSB();
        out_magic = m;
        out_slot  = s;
        return true;
    }
    return false;
}

// ============================================================================
// Global Hardware & Menu Audio Engine
// ============================================================================
DaisySeed g_hw;

struct VoiceStreamer {
    const int16_t* pcm{nullptr};
    uint32_t       samples{0};
    uint32_t       pos_q1{0}; // Fixed-point index in half-samples (24 kHz -> 48 kHz = +1 per frame)
    bool           active{false};
};

struct ToneBeep {
    float    phase{0.0f};
    float    inc{0.0f};
    float    env{0.0f};
    float    decay{0.9994f};
};

volatile VoiceStreamer g_voice;
ToneBeep               g_tones[2];
// Stream voice audio from SRAM so USB DFU QSPI access never collides with playback
alignas(32) int16_t    g_voice_ram[65536];

void TriggerTone(int idx, float freq_hz, float amp, float decay) {
    __disable_irq();
    g_tones[idx].phase = 0.0f;
    g_tones[idx].inc   = freq_hz / 48000.0f;
    g_tones[idx].env   = amp;
    g_tones[idx].decay = decay;
    __enable_irq();
}

void EnsureQspiMemoryMapped();

void PlayAudioSlice(const tml::AudioSlice& slice) {
    if (slice.offset == 0 || slice.samples == 0) return;
    if (slice.offset + slice.samples * 2u > tml::kPackMaxEndOffset) return;
    uint32_t act = tml::LastUsbDfuActivityMs();
    if (act != 0u && (System::GetNow() - act) < 1500u) return;

    uint32_t copy_samples = (slice.samples <= 65536u) ? slice.samples : 65536u;
    __disable_irq();
    g_voice.active = false;
    __enable_irq();

    // Mask USB IRQ briefly (~0.5 ms) so DFU erase/write cannot interrupt QSPI memory-mapped copy
    NVIC_DisableIRQ(OTG_FS_IRQn);
    EnsureQspiMemoryMapped();
    std::memcpy(g_voice_ram,
                reinterpret_cast<const void*>(tml::kQspiMappedBase + slice.offset),
                copy_samples * sizeof(int16_t));
    NVIC_EnableIRQ(OTG_FS_IRQn);

    __disable_irq();
    g_voice.pcm     = g_voice_ram;
    g_voice.samples = copy_samples;
    g_voice.pos_q1  = 0;
    g_voice.active  = true;
    __enable_irq();
}

// Fast parabolic sine approximation (-pi..pi mapped to 0..1 phase)
inline float FastSin(float p) {
    float x = p - std::floor(p);      // 0..1
    float s = (x < 0.5f) ? (x * 4.0f - 1.0f) : (3.0f - x * 4.0f); // triangle -1..1
    return s * (1.5f - 0.5f * s * s); // smooth cubic sine-like wave
}

void BootMenuAudioCallback(AudioHandle::InputBuffer,
                           AudioHandle::OutputBuffer out,
                           size_t                    size) {
    for (size_t i = 0; i < size; ++i) {
        float sig = 0.0f;

        // 1. Stream 24 kHz 16-bit PCM voice clip with 2x linear interpolation to 48 kHz
        if (g_voice.active && g_voice.pcm) {
            uint32_t q1  = g_voice.pos_q1;
            uint32_t idx = q1 >> 1;
            if (idx >= g_voice.samples) {
                g_voice.active = false;
            } else {
                float s0 = static_cast<float>(g_voice.pcm[idx]) * (1.0f / 32768.0f);
                float s1 = (idx + 1u < g_voice.samples)
                               ? static_cast<float>(g_voice.pcm[idx + 1u]) * (1.0f / 32768.0f)
                               : s0;
                sig += ((q1 & 1u) ? 0.5f * (s0 + s1) : s0) * 0.82f;
                g_voice.pos_q1 = q1 + 1u;
            }
        }

        // 2. Add tactile UI synth chimes
        for (int t = 0; t < 2; ++t) {
            if (g_tones[t].env > 0.0002f) {
                sig += FastSin(g_tones[t].phase) * g_tones[t].env;
                g_tones[t].phase += g_tones[t].inc;
                if (g_tones[t].phase >= 1.0f) g_tones[t].phase -= 1.0f;
                g_tones[t].env *= g_tones[t].decay;
            }
        }

        if (sig > 0.95f) sig = 0.95f;
        if (sig < -0.95f) sig = -0.95f;
        out[0][i] = sig;
        out[1][i] = sig;
    }
}

// ============================================================================
// Minimal MPR121 Driver with Bus Recovery, Repeated-START, & Cold/Warm Detection
// ============================================================================
constexpr uint8_t  kMpr121Addr       = 0x5A;
constexpr uint32_t kCalibMagic       = 0x4D43414Cu; // "MCAL"
constexpr uint32_t kBootStampOffset  = tml::kCalibOffset + 0x800u; // 0x03E800
constexpr uint32_t kBootStampMagic   = 0x4D544256u; // "MTBV"
constexpr uint32_t kBootVersionStamp = 0x00020200u; // v2.2

struct __attribute__((packed)) PadCalibData {
    uint32_t magic;
    uint16_t idle_filt[12];
    uint32_t crc32;
};

void EnsureQspiMemoryMapped();

void RecoverI2c1Bus() {
    __HAL_RCC_I2C1_FORCE_RESET();
    System::DelayUs(10);
    __HAL_RCC_I2C1_RELEASE_RESET();
    __HAL_RCC_GPIOB_CLK_ENABLE();

    // Clock out 9 pulses on SCL (PB8) to free SDA (PB9) if RESET interrupted a read
    GPIO_InitTypeDef gpio{};
    gpio.Pin   = GPIO_PIN_8 | GPIO_PIN_9;
    gpio.Mode  = GPIO_MODE_OUTPUT_OD;
    gpio.Pull  = GPIO_PULLUP;
    gpio.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    HAL_GPIO_Init(GPIOB, &gpio);

    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_9, GPIO_PIN_SET);
    for (int k = 0; k < 9; ++k) {
        HAL_GPIO_WritePin(GPIOB, GPIO_PIN_8, GPIO_PIN_RESET);
        System::DelayUs(5);
        HAL_GPIO_WritePin(GPIOB, GPIO_PIN_8, GPIO_PIN_SET);
        System::DelayUs(5);
    }
    // STOP condition
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_9, GPIO_PIN_RESET);
    System::DelayUs(5);
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_8, GPIO_PIN_SET);
    System::DelayUs(5);
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_9, GPIO_PIN_SET);
    System::DelayUs(5);

    HAL_GPIO_DeInit(GPIOB, GPIO_PIN_8 | GPIO_PIN_9);
}

void MprWrite(I2CHandle& i2c, uint8_t reg, uint8_t val) {
    i2c.WriteDataAtAddress(kMpr121Addr, reg, 1, &val, 1, 10);
}

bool MprRead(I2CHandle& i2c, uint8_t reg, uint8_t* dst, uint16_t len) {
    return i2c.ReadDataAtAddress(kMpr121Addr, reg, 1, dst, len, 12) == I2CHandle::Result::OK;
}

void InitTouchI2c(I2CHandle& i2c) {
    RecoverI2c1Bus();
    I2CHandle::Config cfg{};
    cfg.mode           = I2CHandle::Config::Mode::I2C_MASTER;
    cfg.periph         = I2CHandle::Config::Peripheral::I2C_1;
    cfg.speed          = I2CHandle::Config::Speed::I2C_400KHZ;
    cfg.pin_config.scl = Pin(PORTB, 8);
    cfg.pin_config.sda = Pin(PORTB, 9);
    i2c.Init(cfg);
}

void ResetI2c1Hardware() {
    __HAL_RCC_I2C1_FORCE_RESET();
    __NOP();
    __NOP();
    __HAL_RCC_I2C1_RELEASE_RESET();
    HAL_GPIO_DeInit(GPIOB, GPIO_PIN_8 | GPIO_PIN_9);
}

// Configure MPR121 with FIXED charge current/time (AUTOCONFIG OFF, matching libDaisy Mpr121)
// so holding fingers across power-on cannot be compensated away by per-pad CDC scaling!
void ConfigureMpr121Fresh(I2CHandle& i2c) {
    MprWrite(i2c, 0x80, 0x63); // Soft reset
    System::Delay(5);
    MprWrite(i2c, 0x5E, 0x00); // Stop mode

    for (uint8_t i = 0; i < 12; ++i) {
        uint8_t touch_th = (i == 1) ? 16 : 6;
        uint8_t rel_th   = (i == 1) ? 8 : 3;
        MprWrite(i2c, 0x41 + i * 2, touch_th);
        MprWrite(i2c, 0x42 + i * 2, rel_th);
    }

    MprWrite(i2c, 0x2B, 0x01);
    MprWrite(i2c, 0x2C, 0x01);
    MprWrite(i2c, 0x2D, 0x0E);
    MprWrite(i2c, 0x2E, 0x00);
    MprWrite(i2c, 0x2F, 0x01);
    MprWrite(i2c, 0x30, 0x05);
    MprWrite(i2c, 0x31, 0x01);
    MprWrite(i2c, 0x32, 0x00);
    MprWrite(i2c, 0x33, 0x00);
    MprWrite(i2c, 0x34, 0x00);
    MprWrite(i2c, 0x35, 0x00);
    MprWrite(i2c, 0x5B, 0x00);
    MprWrite(i2c, 0x5C, 0x10); // Fixed CDC = 16uA, FFI = 6
    MprWrite(i2c, 0x5D, 0x20); // Fixed CDT = 0.5us, SFI = 4, ESI = 1ms
    MprWrite(i2c, 0x7B, 0x00); // AUTOCONFIG OFF
    MprWrite(i2c, 0x7C, 0x00);
    MprWrite(i2c, 0x5E, 0x8C); // Run all 12 electrodes
}

bool ReadFilteredAll(I2CHandle& i2c, uint16_t filt[12]) {
    uint8_t raw[24] = {};
    if (!MprRead(i2c, 0x04, raw, 24)) return false;
    for (int i = 0; i < 12; ++i) {
        filt[i] = static_cast<uint16_t>((raw[i * 2] | (raw[i * 2 + 1] << 8)) & 0x03FFu);
    }
    return true;
}

bool LoadPadCalib(PadCalibData& out) {
    EnsureQspiMemoryMapped();
    const auto* ptr = reinterpret_cast<const PadCalibData*>(tml::kQspiMappedBase + tml::kCalibOffset);
    if (ptr->magic != kCalibMagic) return false;
    if (tml::Crc32(ptr, sizeof(PadCalibData) - sizeof(uint32_t)) != ptr->crc32) return false;
    out = *ptr;
    return true;
}

void SavePadCalibIfBlank(const uint16_t filt[12]) {
    PadCalibData existing{};
    if (LoadPadCalib(existing)) return;
    // Sanity check: all pads should be healthy (> 80) before saving idle calibration
    for (int i = 0; i < 12; ++i) {
        if (filt[i] < 80u) return;
    }
    PadCalibData cal{};
    cal.magic = kCalibMagic;
    for (int i = 0; i < 12; ++i) cal.idle_filt[i] = filt[i];
    cal.crc32 = tml::Crc32(&cal, sizeof(PadCalibData) - sizeof(uint32_t));

    uint32_t stamp[2] = {kBootStampMagic, kBootVersionStamp};
    g_hw.qspi.Erase(tml::kCalibOffset, tml::kCalibOffset + tml::kCalibBytes);
    g_hw.qspi.Write(tml::kCalibOffset, sizeof(cal), reinterpret_cast<uint8_t*>(&cal));
    g_hw.qspi.Write(kBootStampOffset, sizeof(stamp), reinterpret_cast<uint8_t*>(stamp));
    EnsureQspiMemoryMapped();
    SCB_InvalidateDCache_by_Addr(
        reinterpret_cast<uint32_t*>(tml::kQspiMappedBase + tml::kCalibOffset),
        tml::kCalibBytes);
}

// Returns true once immediately after flashing a new bootloader version (even if QSPI already holds a pack)
bool CheckFirstBootAfterBootloaderFlash() {
    EnsureQspiMemoryMapped();
    const auto* words = reinterpret_cast<const uint32_t*>(tml::kQspiMappedBase + kBootStampOffset);
    if (words[0] == kBootStampMagic && words[1] == kBootVersionStamp) {
        return false;
    }
    PadCalibData cal{};
    bool has_cal = LoadPadCalib(cal);
    uint32_t stamp[2] = {kBootStampMagic, kBootVersionStamp};
    if (words[0] == 0xFFFFFFFFu && words[1] == 0xFFFFFFFFu) {
        g_hw.qspi.Write(kBootStampOffset, sizeof(stamp), reinterpret_cast<uint8_t*>(stamp));
    } else {
        g_hw.qspi.Erase(tml::kCalibOffset, tml::kCalibOffset + tml::kCalibBytes);
        if (has_cal) {
            g_hw.qspi.Write(tml::kCalibOffset, sizeof(cal), reinterpret_cast<uint8_t*>(&cal));
        }
        g_hw.qspi.Write(kBootStampOffset, sizeof(stamp), reinterpret_cast<uint8_t*>(stamp));
    }
    EnsureQspiMemoryMapped();
    SCB_InvalidateDCache_by_Addr(
        reinterpret_cast<uint32_t*>(tml::kQspiMappedBase + tml::kCalibOffset),
        tml::kCalibBytes);
    return true;
}

uint16_t ReadTouchMask(I2CHandle& i2c) {
    uint8_t b[2] = {0, 0};
    if (!MprRead(i2c, 0x00, b, 2)) return 0;
    return static_cast<uint16_t>((b[0] | (static_cast<uint16_t>(b[1]) << 8)) & 0x0FFFu);
}

// Checks whether P10 & P11 are held across BOTH warm reset and cold power-up!
bool CheckBootComboP10P11() {
    constexpr uint16_t kCombo = (1u << 10) | (1u << 11);
    I2CHandle i2c;
    InitTouchI2c(i2c);

    // 1. Warm-reset check BEFORE soft-resetting MPR121:
    // If Daisy Seed was reset while 3V3 stayed live, MPR121 still holds the previous firmware's
    // active baseline. Check BOTH touch_status bits AND raw (baseline - filt) >= 6 on P10 & P11!
    uint8_t ecr = 0;
    if (MprRead(i2c, 0x5E, &ecr, 1) && ((ecr & 0x0Fu) >= 12u)) {
        uint16_t warm_mask = ReadTouchMask(i2c);
        if ((warm_mask & kCombo) == kCombo) {
            return true;
        }
        uint16_t filt[12] = {};
        uint8_t  base[12] = {};
        if (ReadFilteredAll(i2c, filt) && MprRead(i2c, 0x1E, base, 12)) {
            int d10 = static_cast<int>(base[10] << 2) - static_cast<int>(filt[10]);
            int d11 = static_cast<int>(base[11] << 2) - static_cast<int>(filt[11]);
            if (d10 >= 6 && d11 >= 6) {
                return true;
            }
        }
    }

    // 2. Fresh configure with AUTOCONFIG OFF + Cold power-on check
    ConfigureMpr121Fresh(i2c);
    System::Delay(50);

    uint16_t filt[12] = {};
    if (ReadFilteredAll(i2c, filt)) {
        PadCalibData cal{};
        if (LoadPadCalib(cal)) {
            int drop10 = static_cast<int>(cal.idle_filt[10]) - static_cast<int>(filt[10]);
            int drop11 = static_cast<int>(cal.idle_filt[11]) - static_cast<int>(filt[11]);
            if (drop10 >= 16 && drop11 >= 16) {
                return true;
            }
        }
    }

    // 3. Generous 1000 ms boot grace window (LED pulses twice) for pressing P10 + P11 after Reset/power-on
    uint32_t start = System::GetNow();
    bool any_touch_seen = false;
    while ((System::GetNow() - start) < 1000u) {
        uint32_t elapsed = System::GetNow() - start;
        g_hw.SetLed((elapsed < 120u) || (elapsed >= 240u && elapsed < 360u));
        uint16_t m = ReadTouchMask(i2c);
        if (m != 0) any_touch_seen = true;
        if ((m & kCombo) == kCombo) {
            g_hw.SetLed(false);
            return true;
        }
        System::Delay(8);
    }
    g_hw.SetLed(false);

    // If no pads were touched during the window, save clean idle reference for future cold boots!
    if (!any_touch_seen && ReadFilteredAll(i2c, filt)) {
        SavePadCalibIfBlank(filt);
    }

    ResetI2c1Hardware();
    return false;
}

// Checks Daisy Seed physical BOOT button (PG3, active HIGH)
bool IsDaisyBootButtonHeld() {
    GPIO boot_btn;
    boot_btn.Init(Pin(PORTG, 3), GPIO::Mode::INPUT, GPIO::Pull::NOPULL);
    return boot_btn.Read();
}

// ============================================================================
// Pack Manifest Validation & Wear-Leveled Active-Slot Journal
// ============================================================================
void EnsureQspiMemoryMapped() {
    if (g_hw.qspi.GetConfig().mode != QSPIHandle::Config::Mode::MEMORY_MAPPED) {
        QSPIHandle::Config cfg = g_hw.qspi.GetConfig();
        cfg.mode = QSPIHandle::Config::Mode::MEMORY_MAPPED;
        g_hw.qspi.Init(cfg);
    }
}

const tml::PackHeader* GetValidPack() {
    EnsureQspiMemoryMapped();
    const auto* hdr = reinterpret_cast<const tml::PackHeader*>(
        tml::kQspiMappedBase + tml::kPackBaseOffset);
    if (hdr->magic != tml::kPackMagic || hdr->version != tml::kPackVersion) {
        return nullptr;
    }
    if (hdr->pads_per_bank != tml::kPadsPerBank || hdr->bank_count != tml::kNumBanks) {
        return nullptr;
    }
    uint32_t calc = tml::Crc32(hdr, sizeof(tml::PackHeader) - sizeof(uint32_t));
    if (calc != hdr->header_crc32) {
        return nullptr;
    }
    return hdr;
}

bool IsSlotValid(const tml::PackHeader* hdr, uint8_t slot) {
    if (!hdr || slot >= tml::kNumSlots) {
        return false;
    }
    const auto& s = hdr->slots[slot];
    if ((s.flags & tml::kSlotFlagOccupied) == 0) return false;
    if (s.fw_size < 16 || s.fw_offset < tml::kPackBaseOffset) return false;
    if ((s.fw_offset + s.fw_size) > tml::kPackMaxEndOffset) return false;
    uint32_t max_sz = (s.flags & tml::kSlotFlagQspiXip) ? tml::kQspiStageMaxBytes : tml::kSramMaxBytes;
    return s.fw_size <= max_sz;
}

uint8_t FindFallbackSlot(const tml::PackHeader* hdr) {
    if (IsSlotValid(hdr, hdr->default_slot)) return hdr->default_slot;
    for (uint8_t i = 0; i < tml::kNumSlots; ++i) {
        if (IsSlotValid(hdr, i)) return i;
    }
    return 0;
}

uint8_t LoadActiveSlot(const tml::PackHeader* hdr) {
    EnsureQspiMemoryMapped();
    const auto* words = reinterpret_cast<const uint32_t*>(
        tml::kQspiMappedBase + tml::kJournalOffset);
    constexpr size_t kCount = tml::kJournalBytes / sizeof(uint32_t);

    uint8_t active = FindFallbackSlot(hdr);
    for (size_t i = 0; i < kCount; ++i) {
        uint32_t w = words[i];
        if (w == 0xFFFFFFFFu) break;
        uint8_t parsed = 0;
        if (tml::ParseJournalWord(w, hdr->pack_id, parsed) && IsSlotValid(hdr, parsed)) {
            active = parsed;
        }
    }
    return active;
}

void SaveActiveSlot(const tml::PackHeader* hdr, uint8_t slot) {
    EnsureQspiMemoryMapped();
    const auto* words = reinterpret_cast<const uint32_t*>(
        tml::kQspiMappedBase + tml::kJournalOffset);
    constexpr size_t kCount = tml::kJournalBytes / sizeof(uint32_t);

    // Check current tail entry — avoid writing if unchanged
    size_t free_idx = kCount;
    uint8_t last_slot = 0xFF;
    for (size_t i = 0; i < kCount; ++i) {
        if (words[i] == 0xFFFFFFFFu) {
            free_idx = i;
            break;
        }
        tml::ParseJournalWord(words[i], hdr->pack_id, last_slot);
    }
    if (last_slot == slot && free_idx < kCount && free_idx > 0) {
        return;
    }

    uint32_t entry = tml::MakeJournalWord(hdr->pack_id, slot);
    uint32_t write_off = tml::kJournalOffset + static_cast<uint32_t>(free_idx * sizeof(uint32_t));

    if (free_idx >= kCount) {
        // Journal sector full (after 1,024 switches) — erase 4 KB sector and write at index 0
        g_hw.qspi.Erase(tml::kJournalOffset, tml::kJournalOffset + tml::kJournalBytes);
        write_off = tml::kJournalOffset;
    }

    g_hw.qspi.Write(write_off, sizeof(entry), reinterpret_cast<uint8_t*>(&entry));
    EnsureQspiMemoryMapped();
    SCB_InvalidateDCache_by_Addr(
        reinterpret_cast<uint32_t*>(tml::kQspiMappedBase + tml::kJournalOffset),
        tml::kJournalBytes);
}

// ============================================================================
// Firmware Loader & Clean Cortex-M7 Jump (BOOT_SRAM & BOOT_QSPI XIP)
// ============================================================================
bool StageQspiXipIfNeeded(const tml::SlotEntry& s) {
    EnsureQspiMemoryMapped();
    const auto* staged_ptr = reinterpret_cast<const uint8_t*>(
        tml::kQspiMappedBase + tml::kQspiStageOffset);

    // Fast CRC-32 check: if this exact BOOT_QSPI app is already at 0x90040000, boot in 0 ms!
    if (tml::Crc32(staged_ptr, s.fw_size) == s.fw_crc32) {
        return true;
    }

    // Copy from s.fw_offset -> 0x040000 in 4 KB chunks via SRAM buffer
    if (g_hw.qspi.Erase(tml::kQspiStageOffset, tml::kQspiStageOffset + s.fw_size) !=
        QSPIHandle::Result::OK) {
        return false;
    }

    alignas(32) static uint8_t chunk[4096];
    uint32_t remaining = s.fw_size;
    uint32_t pos       = 0;
    bool     led_state = false;

    while (remaining > 0) {
        uint32_t n = (remaining > sizeof(chunk)) ? sizeof(chunk) : remaining;
        EnsureQspiMemoryMapped();
        std::memcpy(chunk,
                    reinterpret_cast<const void*>(tml::kQspiMappedBase + s.fw_offset + pos),
                    n);

        if (g_hw.qspi.Write(tml::kQspiStageOffset + pos, n, chunk) != QSPIHandle::Result::OK) {
            return false;
        }
        pos       += n;
        remaining -= n;
        led_state = !led_state;
        g_hw.SetLed(led_state);
    }

    g_hw.SetLed(false);
    EnsureQspiMemoryMapped();
    SCB_InvalidateDCache_by_Addr(
        reinterpret_cast<uint32_t*>(tml::kQspiMappedBase + tml::kQspiStageOffset),
        (s.fw_size + 31u) & ~31u);
    return tml::Crc32(staged_ptr, s.fw_size) == s.fw_crc32;
}

[[noreturn]] __attribute__((noinline)) void ExecuteFirmwareClean(
    uint32_t exec_base,
    uint32_t src_addr,
    uint32_t fw_size,
    bool     copy_from_qspi) {
    // Populate libDaisy BootInfo in Backup SRAM (0x38800000) so apps see bootloader >= v6.1
    boot_info.status  = System::BootInfo::Type::JUMP;
    boot_info.data    = 0;
    boot_info.version = System::BootInfo::Version::v6_1;

    // Keep all parameters on DTCMRAM stack (0x20000000..0x20020000) before touching 0x24000000
    const uint32_t dst_base = exec_base;
    const uint32_t src_base = src_addr;
    const uint32_t byte_len = fw_size;
    const bool     do_copy  = copy_from_qspi;

    // 1. Mask all interrupts & tear down SysTick/NVIC/DMA/TIM2/MPU BEFORE copying over 0x24000000,
    //    because multitouch_boot's own .data/.bss/uwTick live at 0x24000000..0x24002E08!
    __disable_irq();

    SysTick->CTRL = 0;
    SysTick->LOAD = 0;
    SysTick->VAL  = 0;

    for (int i = 0; i < 8; ++i) {
        NVIC->ICER[i] = 0xFFFFFFFFu;
        NVIC->ICPR[i] = 0xFFFFFFFFu;
    }

    MPU->CTRL = 0;
    __DSB();
    __ISB();

    // Reset peripherals touched by bootloader (leave QSPI & GPIO enabled)
    RCC->AHB1RSTR |= (RCC_AHB1RSTR_DMA1RST | RCC_AHB1RSTR_DMA2RST | RCC_AHB1RSTR_USB1OTGHSRST);
    RCC->AHB1RSTR &= ~(RCC_AHB1RSTR_DMA1RST | RCC_AHB1RSTR_DMA2RST | RCC_AHB1RSTR_USB1OTGHSRST);
    RCC->AHB3RSTR |= RCC_AHB3RSTR_MDMARST;
    RCC->AHB3RSTR &= ~RCC_AHB3RSTR_MDMARST;
    RCC->APB1LRSTR |= (RCC_APB1LRSTR_TIM2RST | RCC_APB1LRSTR_I2C1RST);
    RCC->APB1LRSTR &= ~(RCC_APB1LRSTR_TIM2RST | RCC_APB1LRSTR_I2C1RST);
    RCC->APB2RSTR |= RCC_APB2RSTR_SAI1RST;
    RCC->APB2RSTR &= ~RCC_APB2RSTR_SAI1RST;
    __DSB();

    // 2. Flush & disable D-Cache and I-Cache BEFORE writing target RAM
    SCB_CleanInvalidateDCache();
    SCB_DisableDCache();
    SCB_InvalidateICache();
    SCB_DisableICache();
    __DSB();
    __ISB();

    // Clock D2 SRAM1/2/3 cleanly for RAM_D2 and DMA_BUFFER_MEM_SECTION apps
    RCC->AHB2ENR |= (RCC_AHB2ENR_D2SRAM1EN | RCC_AHB2ENR_D2SRAM2EN | RCC_AHB2ENR_D2SRAM3EN);
    __DSB();

    // 3. Copy payload from memory-mapped QSPI to physical SRAM / RAM_D2 using pure locals
    if (do_copy) {
        volatile uint32_t*       dst_w = reinterpret_cast<volatile uint32_t*>(dst_base);
        const volatile uint32_t* src_w = reinterpret_cast<const volatile uint32_t*>(src_base);
        uint32_t words = byte_len >> 2;
        for (uint32_t i = 0; i < words; ++i) {
            dst_w[i] = src_w[i];
        }
        uint32_t rem = byte_len & 3u;
        if (rem) {
            volatile uint8_t*       dst_b = reinterpret_cast<volatile uint8_t*>(dst_base + (words << 2));
            const volatile uint8_t* src_b = reinterpret_cast<const volatile uint8_t*>(src_base + (words << 2));
            for (uint32_t i = 0; i < rem; ++i) {
                dst_b[i] = src_b[i];
            }
        }
        __DSB();
        __ISB();
    }

    // 4. Switch SYSCLK cleanly back to HSI (64 MHz) & stop PLL1..3 so apps configuring
    //    either 400 MHz (VOS1) or 480 MHz Boost (VOS0) succeed in HAL_RCC_OscConfig()
    RCC->CR |= RCC_CR_HSION;
    while ((RCC->CR & RCC_CR_HSIRDY) == 0u) {}
    RCC->CFGR = 0u;
    while ((RCC->CFGR & RCC_CFGR_SWS) != 0u) {}
    RCC->D1CFGR = 0u;
    RCC->D2CFGR = 0u;
    RCC->D3CFGR = 0u;
    RCC->CR &= ~(RCC_CR_PLL1ON | RCC_CR_PLL2ON | RCC_CR_PLL3ON);
    __DSB();
    __ISB();

    uint32_t initial_sp    = *reinterpret_cast<const volatile uint32_t*>(dst_base);
    uint32_t reset_handler = *reinterpret_cast<const volatile uint32_t*>(dst_base + 4u);

    SCB->VTOR = dst_base;
    __DSB();
    __ISB();

    __set_CONTROL(0u);
    __set_MSP(initial_sp);
    __DSB();
    __ISB();
    __enable_irq();

    auto entry = reinterpret_cast<void (*)()>(reset_handler);
    entry();
    while (true) {}
}

void BootSlot(const tml::PackHeader* hdr, uint8_t slot) {
    if (!IsSlotValid(hdr, slot)) {
        slot = FindFallbackSlot(hdr);
        if (!IsSlotValid(hdr, slot)) return;
    }

    const auto& s = hdr->slots[slot];
    EnsureQspiMemoryMapped();

    if (s.flags & tml::kSlotFlagQspiXip) {
        if (!StageQspiXipIfNeeded(s)) return;
        ExecuteFirmwareClean(tml::kQspiMappedBase + tml::kQspiStageOffset, 0u, 0u, false);
    } else {
        // Inspect vector table Reset_Handler to choose AXI SRAM (0x24000000) vs RAM_D2 (0x30008000)
        const uint32_t src_addr   = tml::kQspiMappedBase + s.fw_offset;
        uint32_t       reset_addr = reinterpret_cast<const uint32_t*>(src_addr)[1];
        uint32_t       exec_base  = tml::kSramExecBase;
        if (reset_addr >= tml::kRamD2ExecBase &&
            reset_addr < (tml::kRamD2ExecBase + tml::kRamD2MaxBytes)) {
            if (s.fw_size > tml::kRamD2MaxBytes) return;
            exec_base = tml::kRamD2ExecBase;
        }
        ExecuteFirmwareClean(exec_base, src_addr, s.fw_size, true);
    }
}

// ============================================================================
// 3-Bank Interactive Spoken Boot Menu (Switch A: Up=Bank 1, Center=Bank 2, Down=Bank 3)
//   - Switch A selects Bank 1..3 (3 x 10 pads = 30 slots)
//   - Tapping P00..P09 previews & speaks the slot in the active Switch A bank
//   - Tapping P11 (or holding a slot pad 1.3s) confirms & boots!
//   - Holding P10 (1.8s) enters USB QSPI DFU Update Mode!
// ============================================================================
uint8_t ReadSwitchABank(Switch3& sw_a) {
    int pos = sw_a.Read();
    if (pos == Switch3::POS_UP)   return 0; // Up     = Bank 1
    if (pos == Switch3::POS_DOWN) return 2; // Down   = Bank 3
    return 1;                               // Center = Bank 2
}

void AnnounceBank(const tml::PackHeader* hdr, uint8_t bank) {
    float root = 330.0f + bank * 66.0f;
    TriggerTone(0, root,        0.11f, 0.9991f);
    TriggerTone(1, root * 1.5f, 0.09f, 0.9992f);
    if (bank < tml::kNumBanks && hdr->prompt_banks[bank].samples > 0) {
        PlayAudioSlice(hdr->prompt_banks[bank]);
    }
}

[[noreturn]] void RunSpokenBootMenu(const tml::PackHeader* hdr) {
    I2CHandle i2c;
    InitTouchI2c(i2c);
    ConfigureMpr121Fresh(i2c);

    // Restore saved idle baselines for P10/P11 if present so already-held fingers remain detected
    PadCalibData cal{};
    if (LoadPadCalib(cal)) {
        MprWrite(i2c, 0x5E, 0x00);
        MprWrite(i2c, 0x1E + 10, static_cast<uint8_t>(cal.idle_filt[10] >> 2));
        MprWrite(i2c, 0x1E + 11, static_cast<uint8_t>(cal.idle_filt[11] >> 2));
        MprWrite(i2c, 0x5E, 0x8C);
    }

    // Initialize Touch 2 Left 3-position toggle (Switch A: D9 = Up, D8 = Down)
    Switch3 sw_a;
    sw_a.Init(seed::D9, seed::D8);
    System::Delay(50);

    g_hw.SetAudioBlockSize(48);
    g_hw.SetAudioSampleRate(SaiHandle::Config::SampleRate::SAI_48KHZ);
    g_hw.StartAudio(BootMenuAudioCallback);

    uint8_t  selected        = LoadActiveSlot(hdr);
    uint8_t  current_bank    = ReadSwitchABank(sw_a);
    uint8_t  pending_bank    = current_bank;
    uint32_t bank_changed_ms = 0;

    // Entry greeting: announce "Select instrument", then the currently loaded firmware name
    const tml::AudioSlice* queued_voice   = nullptr;
    uint32_t               queued_ready_ms = 0;
    TriggerTone(0, 440.0f, 0.14f, 0.9993f);
    TriggerTone(1, 659.25f, 0.11f, 0.9994f);
    if (hdr->prompt_menu.samples > 0) {
        PlayAudioSlice(hdr->prompt_menu);
        if (IsSlotValid(hdr, selected) && hdr->slots[selected].spoken_name.samples > 0) {
            queued_voice = &hdr->slots[selected].spoken_name;
        }
    } else if (IsSlotValid(hdr, selected)) {
        PlayAudioSlice(hdr->slots[selected].spoken_name);
    }

        // Wait for initial P10 + P11 hold to be released before processing taps
    uint32_t wait_rel = System::GetNow();
    while ((System::GetNow() - wait_rel) < 2500u) {
        if ((ReadTouchMask(i2c) & ((1u << 10) | (1u << 11))) == 0) break;
        g_hw.SetLed(((System::GetNow() / 80u) & 1u) != 0);
        System::Delay(8);
    }

    uint16_t prev_mask       = ReadTouchMask(i2c);
    int8_t   held_slot_pad   = -1;
    uint32_t held_slot_since = 0;
    uint32_t p10_held_since  = 0;

    // Expose USB QSPI DFU automatically inside the voice menu so users can inspect
    // installed versions or flash updates directly without entering a separate mode.
    tml::StartUsbDfuQspi(g_hw);

    // Musical scale frequencies (A minor pentatonic) as pitch cue alongside spoken name
    static constexpr float kPadScaleHz[10] = {
        220.0f, 261.63f, 293.66f, 329.63f, 392.0f,
        440.0f, 523.25f, 587.33f, 659.25f, 783.99f
    };

    while (true) {
        uint32_t now  = System::GetNow();

        // Pause pad/QSPI reads while browser/dfu-util is actively erasing or writing QSPI
        uint32_t dfu_act = tml::LastUsbDfuActivityMs();
        if (dfu_act != 0u && (now - dfu_act) < 1500u) {
            queued_voice = nullptr;
            g_hw.SetLed(((now / 35u) & 1u) != 0);
            System::Delay(6);
            continue;
        }

        uint16_t mask = ReadTouchMask(i2c);
        uint16_t rise = static_cast<uint16_t>(mask & ~prev_mask);
        prev_mask     = mask;

        // Play queued current-firmware announcement 120 ms after "Select instrument" ends
        if (queued_voice) {
            if (!g_voice.active) {
                if (queued_ready_ms == 0) {
                    queued_ready_ms = now;
                } else if ((now - queued_ready_ms) >= 120u) {
                    PlayAudioSlice(*queued_voice);
                    queued_voice    = nullptr;
                    queued_ready_ms = 0;
                }
            } else {
                queued_ready_ms = 0;
            }
        }

        // Blink LED 1, 2, or 3 times per cycle to indicate Bank 1, 2, or 3 visually
        uint32_t cycle     = now % 900u;
        uint32_t pulse_idx = cycle / 150u;
        bool     bank_blink = (pulse_idx <= current_bank) && ((cycle % 150u) < 70u);
        g_hw.SetLed(g_voice.active || bank_blink);

        // 0. Check Switch A bank position with 25 ms debounce
        uint8_t phys_bank = ReadSwitchABank(sw_a);
        if (phys_bank != pending_bank) {
            pending_bank    = phys_bank;
            bank_changed_ms = now;
        } else if (phys_bank != current_bank && (now - bank_changed_ms) >= 25u) {
            current_bank  = phys_bank;
            held_slot_pad = -1;
            queued_voice  = nullptr;
            AnnounceBank(hdr, current_bank);
        }

        // 1. Check slot pads P00..P09 within current_bank
        for (uint8_t pad = 0; pad < tml::kPadsPerBank; ++pad) {
            if (rise & (1u << pad)) {
                queued_voice = nullptr;
                uint8_t global_slot = static_cast<uint8_t>(current_bank * tml::kPadsPerBank + pad);
                if (IsSlotValid(hdr, global_slot)) {
                    selected        = global_slot;
                    held_slot_pad   = static_cast<int8_t>(pad);
                    held_slot_since = now;
                    TriggerTone(0, kPadScaleHz[pad], 0.10f, 0.9990f);
                    PlayAudioSlice(hdr->slots[global_slot].spoken_name);
                } else {
                    // Empty slot: soft low double-thud
                    held_slot_pad = -1;
                    TriggerTone(0, 130.81f, 0.14f, 0.9988f);
                    TriggerTone(1, 98.00f,  0.12f, 0.9988f);
                }
            }
        }

        // Long-holding an occupied slot pad (1.3s) also confirms & boots for one-finger convenience
        if (held_slot_pad >= 0) {
            if ((mask & (1u << held_slot_pad)) == 0) {
                held_slot_pad = -1;
            } else if (!g_voice.active && (now - held_slot_since) > 1300u) {
                rise |= (1u << 11); // Treat as Confirm!
            }
        }

        // 2. Tap P11 (Top-Right) -> Confirm, announce firmware name, and Boot selected slot
        if ((rise & (1u << 11)) && !(mask & (1u << 10))) {
            if (IsSlotValid(hdr, selected)) {
                queued_voice = nullptr;
                TriggerTone(0, 523.25f, 0.16f, 0.9992f);
                TriggerTone(1, 1046.5f, 0.14f, 0.9993f);
                if (hdr->slots[selected].spoken_name.samples > 0) {
                    PlayAudioSlice(hdr->slots[selected].spoken_name);
                    uint32_t t0 = System::GetNow();
                    while (g_voice.active && (System::GetNow() - t0) < 1800u) {
                        System::Delay(10);
                    }
                } else {
                    System::Delay(140);
                }
                g_hw.StopAudio();
                SaveActiveSlot(hdr, selected);
                WriteScratch(kScratchMagicBoot, selected);
                HAL_NVIC_SystemReset();
            }
        }

        // 3. Hold P10 (Top-Left) for 1.8s -> Enter USB QSPI DFU Update Mode
        if ((mask & (1u << 10)) && !(mask & (1u << 11))) {
            queued_voice = nullptr;
            if (p10_held_since == 0) {
                p10_held_since = now;
                TriggerTone(0, 330.0f, 0.08f, 0.9988f);
            } else if ((now - p10_held_since) > 1800u) {
                TriggerTone(0, 587.33f, 0.15f, 0.9993f);
                TriggerTone(1, 880.00f, 0.15f, 0.9993f);
                if (hdr->prompt_dfu.samples > 0) {
                    PlayAudioSlice(hdr->prompt_dfu);
                    uint32_t t0 = System::GetNow();
                    while (g_voice.active && (System::GetNow() - t0) < 1600u) {
                        System::Delay(10);
                    }
                } else {
                    System::Delay(220);
                }
                g_hw.StopAudio();
                WriteScratch(kScratchMagicDfu, 0);
                HAL_NVIC_SystemReset();
            }
        } else {
            p10_held_since = 0;
        }

        System::Delay(6);
    }
}

// ============================================================================
// USB QSPI DFU Update Mode (0483:df11 WebDFU / dfu-util Target)
// ============================================================================
[[noreturn]] void RunUsbDfuMode(bool allow_pad_exit) {
    EnsureQspiMemoryMapped();
    tml::StartUsbDfuQspi(g_hw);

    I2CHandle i2c;
    if (allow_pad_exit) {
        InitTouchI2c(i2c);
        ConfigureMpr121Fresh(i2c);
    }

    uint32_t pwm_phase = 0;
    while (true) {
        uint32_t now = System::GetNow();

        // Rapid blink during active USB DFU erase/write; smooth breathing pulse when idle
        if ((now - tml::LastUsbDfuActivityMs()) < 150u) {
            g_hw.SetLed(((now / 35u) & 1u) != 0);
            System::Delay(5);
        } else {
            // Software PWM breathing LED (~2s period)
            uint32_t mod  = now % 2000u;
            uint32_t duty = (mod < 1000u) ? (mod / 10u) : ((2000u - mod) / 10u); // 0..100
            pwm_phase     = (pwm_phase + 17u) % 100u;
            g_hw.SetLed(pwm_phase < duty);
            System::DelayUs(250);
        }

        // Tap P11 (when idle and a valid pack exists) to exit DFU back to instrument
        if (allow_pad_exit && (now % 64u) == 0 && (now - tml::LastUsbDfuActivityMs()) > 1000u) {
            uint16_t m = ReadTouchMask(i2c);
            if ((m & (1u << 11)) && !(m & (1u << 10))) {
                if (const auto* hdr = GetValidPack()) {
                    WriteScratch(kScratchMagicBoot, LoadActiveSlot(hdr));
                    HAL_NVIC_SystemReset();
                }
            }
        }
    }
}

} // namespace

int main() {
    g_hw.Init();
    System::InitBackupSram();

    // 1. Check if a running firmware requested ResetToBootloader(DAISY...)
    if (boot_info.status == System::BootInfo::Type::SKIP_TIMEOUT ||
        boot_info.status == System::BootInfo::Type::INF_TIMEOUT) {
        boot_info.status = System::BootInfo::Type::INVALID;
        RunUsbDfuMode(GetValidPack() != nullptr);
    }

    // 2. Check our own Two-Stage Backup SRAM handoff ("BOOT" or "DFU!")
    uint32_t scratch_magic = 0;
    uint8_t  scratch_slot  = 0;
    if (ConsumeScratch(scratch_magic, scratch_slot)) {
        if (scratch_magic == kScratchMagicDfu) {
            RunUsbDfuMode(GetValidPack() != nullptr);
        }
        if (const auto* hdr = GetValidPack()) {
            BootSlot(hdr, scratch_slot);
        }
    }

    // 3. Hardware fallback: physical Daisy BOOT button (PG3) held right after reset
    if (IsDaisyBootButtonHeld()) {
        RunUsbDfuMode(GetValidPack() != nullptr);
    }

    // 4. Verify QSPI has a valid Pack Image AND check if bootloader was just updated/installed.
    //    If newly flashed or blank QSPI, enter USB DFU automatically so Step 2 works right away!
    const tml::PackHeader* hdr = GetValidPack();
    if (!hdr || CheckFirstBootAfterBootloaderFlash()) {
        RunUsbDfuMode(hdr != nullptr);
    }

    // 5. Check if P10 + P11 are held on Reset -> enter interactive Spoken Boot Menu!
    if (CheckBootComboP10P11()) {
        RunSpokenBootMenu(hdr);
    }

    // 6. Normal power-on: boot the active slot immediately with untouched Audio/DMA/USB!
    BootSlot(hdr, LoadActiveSlot(hdr));

    // Fallback to DFU if no valid slot was occupied in the pack
    RunUsbDfuMode(false);
}
