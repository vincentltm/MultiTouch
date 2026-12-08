#pragma once

#include "daisy_seed.h"
#include <cstdint>

namespace tml {

// Starts the STM32 USB Device Full-Speed stack as a DfuSe QSPI Flash target
// (VID 0x0483, PID 0xDF11, "@Flash /0x90000000/64*4Kg/0x90040000/60*64Kg/0x90400000/61*64Kg")
// compatible with WebDFU (flash.daisy.audio / Web Packer) and dfu-util.
void StartUsbDfuQspi(daisy::DaisySeed& hw);

// Returns the timestamp (System::GetNow()) of the most recent DFU erase/write activity,
// used to blink the onboard LED rapidly during transfers.
uint32_t LastUsbDfuActivityMs();

} // namespace tml
