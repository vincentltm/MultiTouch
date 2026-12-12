#include "usb_dfu_qspi.h"
#include "../common/pack_format.h"

extern "C" {
#include "usbd_core.h"
#include "usbd_ctlreq.h"
#include "usbd_def.h"
#include "usbd_dfu.h"

// Defined in libDaisy src/hid/usb.cpp (alongside OTG_FS_IRQHandler)
extern USBD_HandleTypeDef hUsbDeviceFS;
}

#include <cstring>

using namespace daisy;

namespace tml {

namespace {

DaisySeed*        g_hw               = nullptr;
volatile uint32_t g_last_activity_ms = 0;

// DfuSe memory map string:
// - 0x90000000 .. 0x9003FFFF : 64 x 4 KB sectors  (256 KB)
// - 0x90040000 .. 0x903FFFFF : 60 x 64 KB blocks  (3840 KB)
// - 0x90400000 .. 0x907CFFFF : 61 x 64 KB blocks  (3904 KB; top 192 KB 0x7D0000..0x7FFFFF protected)
constexpr const char* kDfuFlashDesc =
    "@Flash /0x90000000/64*4Kg/0x90040000/60*64Kg/0x90400000/61*64Kg";

constexpr uint16_t kDfuVid           = 0x0483; // STMicroelectronics / Daisy DFU VID
constexpr uint16_t kDfuPid           = 0xDF11; // Standard STM32 / Daisy DFU PID
constexpr uint16_t kDfuLangId        = 1033;
constexpr const char* kMfgStr        = "Synthux Academy";
constexpr const char* kProdStr       = "MultiTouch Bootloader";
constexpr const char* kSerialStr     = "MULTITOUCH-2";
constexpr const char* kCfgStr        = "DFU Config";
constexpr const char* kItfStr        = "DFU Interface";

__ALIGN_BEGIN uint8_t g_dev_desc[USB_LEN_DEV_DESC] __ALIGN_END = {
    0x12,                       // bLength
    USB_DESC_TYPE_DEVICE,       // bDescriptorType
    0x00, 0x02,                 // bcdUSB = 2.00
    0x00,                       // bDeviceClass (defined at interface level)
    0x00,                       // bDeviceSubClass
    0x00,                       // bDeviceProtocol
    USB_MAX_EP0_SIZE,           // bMaxPacketSize
    LOBYTE(kDfuVid), HIBYTE(kDfuVid),
    LOBYTE(kDfuPid), HIBYTE(kDfuPid),
    0x20, 0x02,                 // bcdDevice = 2.20 (v2.2)
    USBD_IDX_MFC_STR,
    USBD_IDX_PRODUCT_STR,
    USBD_IDX_SERIAL_STR,
    USBD_MAX_NUM_CONFIGURATION
};

__ALIGN_BEGIN uint8_t g_lang_desc[USB_LEN_LANGID_STR_DESC] __ALIGN_END = {
    USB_LEN_LANGID_STR_DESC,
    USB_DESC_TYPE_STRING,
    LOBYTE(kDfuLangId),
    HIBYTE(kDfuLangId)
};

__ALIGN_BEGIN uint8_t g_str_desc[USBD_MAX_STR_DESC_SIZ] __ALIGN_END;

uint8_t* GetDeviceDesc(USBD_SpeedTypeDef, uint16_t* length) {
    *length = sizeof(g_dev_desc);
    return g_dev_desc;
}
uint8_t* GetLangIdDesc(USBD_SpeedTypeDef, uint16_t* length) {
    *length = sizeof(g_lang_desc);
    return g_lang_desc;
}
uint8_t* GetMfgDesc(USBD_SpeedTypeDef, uint16_t* length) {
    USBD_GetString((uint8_t*)kMfgStr, g_str_desc, length);
    return g_str_desc;
}
uint8_t* GetProdDesc(USBD_SpeedTypeDef, uint16_t* length) {
    USBD_GetString((uint8_t*)kProdStr, g_str_desc, length);
    return g_str_desc;
}
uint8_t* GetSerialDesc(USBD_SpeedTypeDef, uint16_t* length) {
    USBD_GetString((uint8_t*)kSerialStr, g_str_desc, length);
    return g_str_desc;
}
uint8_t* GetConfigStrDesc(USBD_SpeedTypeDef, uint16_t* length) {
    USBD_GetString((uint8_t*)kCfgStr, g_str_desc, length);
    return g_str_desc;
}
uint8_t* GetInterfaceStrDesc(USBD_SpeedTypeDef, uint16_t* length) {
    USBD_GetString((uint8_t*)kItfStr, g_str_desc, length);
    return g_str_desc;
}

USBD_DescriptorsTypeDef g_dfu_desc = {
    GetDeviceDesc,
    GetLangIdDesc,
    GetMfgDesc,
    GetProdDesc,
    GetSerialDesc,
    GetConfigStrDesc,
    GetInterfaceStrDesc
};

// ---------------------------------------------------------------------------
// USBD_DFU Media Callbacks backed by Daisy QSPIHandle
// ---------------------------------------------------------------------------

uint16_t MemInit() {
    return USBD_OK;
}

uint16_t MemDeInit() {
    if (g_hw) {
        // Ensure QSPI returns to memory-mapped mode when leaving DFU
        QSPIHandle::Config cfg = g_hw->qspi.GetConfig();
        cfg.mode = QSPIHandle::Config::Mode::MEMORY_MAPPED;
        g_hw->qspi.Init(cfg);
    }
    return USBD_OK;
}

uint16_t MemErase(uint32_t addr) {
    if (!g_hw) return USBD_FAIL;
    if (addr < kQspiMappedBase || addr >= (kQspiMappedBase + kPackMaxEndOffset)) {
        return USBD_FAIL;
    }
    g_last_activity_ms = System::GetNow();
    uint32_t offset = addr - kQspiMappedBase;
    uint32_t span   = (offset < kQspiStageOffset) ? 0x1000u : 0x10000u;
    if (g_hw->qspi.Erase(offset, offset + span) != QSPIHandle::Result::OK) {
        return USBD_FAIL;
    }
    SCB_InvalidateDCache_by_Addr(reinterpret_cast<uint32_t*>(addr), span);
    return USBD_OK;
}

uint16_t MemWrite(uint8_t* src, uint8_t* dest, uint32_t len) {
    if (!g_hw) return USBD_FAIL;
    uint32_t addr = reinterpret_cast<uint32_t>(dest);
    if (addr < kQspiMappedBase || (addr + len) > (kQspiMappedBase + kPackMaxEndOffset)) {
        return USBD_FAIL;
    }
    g_last_activity_ms = System::GetNow();
    uint32_t offset = addr - kQspiMappedBase;
    if (g_hw->qspi.Write(offset, len, src) != QSPIHandle::Result::OK) {
        return USBD_FAIL;
    }
    SCB_InvalidateDCache_by_Addr(reinterpret_cast<uint32_t*>(addr & ~31u),
                                 ((len + 63u) & ~31u));
    return USBD_OK;
}

uint8_t* MemRead(uint8_t* src, uint8_t* dest, uint32_t len) {
    uint32_t addr = reinterpret_cast<uint32_t>(src);
    if (addr < kQspiMappedBase || (addr + len) > (kQspiMappedBase + 0x800000u)) {
        return dest;
    }
    // Ensure QSPI is memory-mapped before direct read
    if (g_hw && g_hw->qspi.GetConfig().mode != QSPIHandle::Config::Mode::MEMORY_MAPPED) {
        QSPIHandle::Config cfg = g_hw->qspi.GetConfig();
        cfg.mode = QSPIHandle::Config::Mode::MEMORY_MAPPED;
        g_hw->qspi.Init(cfg);
    }
    std::memcpy(dest, src, len);
    return dest;
}

uint16_t MemGetStatus(uint32_t, uint8_t cmd, uint8_t* buffer) {
    // Poll timeout hint (24-bit little-endian ms)
    uint16_t ms = (cmd == DFU_MEDIA_ERASE) ? 25 : 2;
    buffer[1] = static_cast<uint8_t>(ms & 0xFF);
    buffer[2] = static_cast<uint8_t>((ms >> 8) & 0xFF);
    buffer[3] = 0;
    return USBD_OK;
}

USBD_DFU_MediaTypeDef g_dfu_qspi_fops = {
    reinterpret_cast<uint8_t*>(const_cast<char*>(kDfuFlashDesc)),
    MemInit,
    MemDeInit,
    MemErase,
    MemWrite,
    MemRead,
    MemGetStatus
};

} // namespace

void StartUsbDfuQspi(DaisySeed& hw) {
    g_hw = &hw;
    HAL_PWREx_EnableUSBVoltageDetector();

    USBD_Init(&hUsbDeviceFS, &g_dfu_desc, DEVICE_FS);

    // Crucial: USBD_LL_Init sets OTG_FS_IRQn to preemption priority 0, which matches
    // SysTick_IRQn and would block HAL_GetTick() timeouts during QSPI erase/write inside
    // EP0_RxReady. Lower USB IRQ priority to 2 so SysTick (0) always preempts cleanly.
    HAL_NVIC_SetPriority(SysTick_IRQn, 0, 0);
    HAL_NVIC_SetPriority(OTG_FS_IRQn, 2, 0);
    HAL_NVIC_SetPriority(OTG_FS_EP1_OUT_IRQn, 2, 0);
    HAL_NVIC_SetPriority(OTG_FS_EP1_IN_IRQn, 2, 0);

    USBD_RegisterClass(&hUsbDeviceFS, &USBD_DFU);
    USBD_DFU_RegisterMedia(&hUsbDeviceFS, &g_dfu_qspi_fops);
    USBD_Start(&hUsbDeviceFS);
}

uint32_t LastUsbDfuActivityMs() {
    return g_last_activity_ms;
}

} // namespace tml
