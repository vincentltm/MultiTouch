/* MultiTouch — 3-Bank Binary Packer + WebDFU Flasher (no audio preview) */
(() => {
  'use strict';

  const PACK_BASE_OFFSET    = 0x0C0000;
  const ADDR_INTERNAL       = 0x08000000;
  const ADDR_QSPI_SOLO      = 0x90040000;
  const ADDR_PACK_QSPI      = 0x900C0000;
  const PACK_MAX_END_OFFSET = 0x7D0000;
  const PACK_BUDGET_BYTES   = PACK_MAX_END_OFFSET - PACK_BASE_OFFSET;
  const SRAM_MAX_BYTES      = 480 * 1024;
  const RAM_D2_MAX_BYTES    = 256 * 1024;
  const QSPI_STAGE_MAX      = 512 * 1024;

  const PACK_MAGIC          = 0x324C4D54; // "TML2"
  const PACK_VERSION        = 2;
  const NUM_BANKS           = 3;          // Switch A: Up=Official, Center=Community, Down=Residency
  const PADS_PER_BANK       = 10;         // P00..P09
  const NUM_SLOTS           = NUM_BANKS * PADS_PER_BANK;
  const HEADER_PREFIX_SIZE  = 64;
  const SLOT_SIZE           = 80;
  const HEADER_SIZE         = HEADER_PREFIX_SIZE + NUM_SLOTS * SLOT_SIZE + 4; // 2468 B

  const SLOT_FLAG_OCCUPIED  = 1 << 0;
  const SLOT_FLAG_QSPI_XIP  = 1 << 1;

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes, seed = 0) {
    let c = (~seed) >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    }
    return (~c) >>> 0;
  }

  function classifyFirmware(buf) {
    if (!buf || buf.byteLength < 8) return { kind: 'unknown', region: 'UNKNOWN', sp: 0, reset: 0 };
    const v = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer, buf.byteOffset || 0, buf.byteLength);
    const sp = v.getUint32(0, true);
    const reset = v.getUint32(4, true);
    const within = (n, a, b) => n >= a && n <= b;
    const stackOk = within(sp, 0x20000000, 0x20020000) ||
                    within(sp, 0x24000000, 0x24080000) ||
                    within(sp, 0x30000000, 0x30048000) ||
                    within(sp, 0x38000000, 0x38010000);
    if (!stackOk || !(reset & 1)) return { kind: 'unknown', region: 'UNKNOWN', sp, reset };
    if (reset >= 0x24000000 && reset < 0x24080000) return { kind: 'sram', region: 'SRAM', sp, reset };
    if (reset >= 0x30008000 && reset < 0x30048000) return { kind: 'sram', region: 'RAM_D2', sp, reset };
    if (reset >= 0x90040000 && reset < 0x90800000) return { kind: 'qspi', region: 'QSPI', sp, reset };
    if (reset >= 0x08000000 && reset < 0x08020000) return { kind: 'internal', region: 'FLASH', sp, reset };
    return { kind: 'unknown', region: 'UNKNOWN', sp, reset };
  }

  function writeFixedAscii(targetU8, offset, maxLen, str) {
    const enc = new TextEncoder().encode(String(str || ''));
    const n = Math.min(enc.length, maxLen - 1);
    targetU8.fill(0, offset, offset + maxLen);
    targetU8.set(enc.subarray(0, n), offset);
  }

  function readFixedAscii(u8, offset, maxLen) {
    let end = offset;
    const limit = offset + maxLen;
    while (end < limit && u8[end] !== 0) end++;
    return new TextDecoder().decode(u8.subarray(offset, end));
  }

  function parsePackHeader(buf) {
    if (!buf || buf.byteLength < HEADER_SIZE) return null;
    const u8 = new Uint8Array(buf instanceof ArrayBuffer ? buf : buf.buffer, buf.byteOffset || 0, HEADER_SIZE);
    const dv = new DataView(u8.buffer, u8.byteOffset, HEADER_SIZE);
    if (dv.getUint32(0, true) !== PACK_MAGIC) return null;
    if (dv.getUint16(4, true) !== PACK_VERSION) return null;
    if (dv.getUint8(6) !== NUM_BANKS || dv.getUint8(7) !== PADS_PER_BANK) return null;
    const calc = crc32(u8.subarray(0, HEADER_SIZE - 4));
    if (calc !== dv.getUint32(HEADER_SIZE - 4, true)) return null;

    const slots = [];
    for (let i = 0; i < NUM_SLOTS; i++) {
      const base = HEADER_PREFIX_SIZE + i * SLOT_SIZE;
      const flags = dv.getUint32(base + 0, true);
      if ((flags & SLOT_FLAG_OCCUPIED) === 0) continue;
      slots.push({
        slot: i,
        flags,
        isQspiXip: (flags & SLOT_FLAG_QSPI_XIP) !== 0,
        fwSize: dv.getUint32(base + 8, true),
        fwCrc32: dv.getUint32(base + 12, true),
        id: readFixedAscii(u8, base + 24, 24),
        name: readFixedAscii(u8, base + 48, 32),
      });
    }
    return {
      defaultSlot: dv.getUint8(8),
      packId: dv.getUint32(12, true),
      totalBytes: dv.getUint32(16, true),
      slots,
    };
  }

  function buildPackBinary({
    slots,
    defaultSlot = 0,
    promptMenuPcm = null,
    promptDfuPcm = null,
    promptBanksPcm = [],
  }) {
    const chunks = [];
    let payloadLen = 0;

    function appendBlob(u8) {
      if (!u8 || !u8.byteLength) return 0;
      const pad = (4 - (payloadLen % 4)) % 4;
      if (pad) {
        chunks.push(new Uint8Array(pad).fill(0xFF));
        payloadLen += pad;
      }
      const qspiOffset = PACK_BASE_OFFSET + HEADER_SIZE + payloadLen;
      chunks.push(u8);
      payloadLen += u8.byteLength;
      return qspiOffset;
    }

    const pmU8 = promptMenuPcm ? new Uint8Array(promptMenuPcm) : null;
    const pdU8 = promptDfuPcm ? new Uint8Array(promptDfuPcm) : null;
    const pmOff = appendBlob(pmU8);
    const pmSamples = pmU8 ? Math.floor(pmU8.byteLength / 2) : 0;
    const pdOff = appendBlob(pdU8);
    const pdSamples = pdU8 ? Math.floor(pdU8.byteLength / 2) : 0;

    const bankOffsets = [];
    const bankSamples = [];
    for (let b = 0; b < NUM_BANKS; b++) {
      const bU8 = promptBanksPcm[b] ? new Uint8Array(promptBanksPcm[b]) : null;
      bankOffsets.push(appendBlob(bU8));
      bankSamples.push(bU8 ? Math.floor(bU8.byteLength / 2) : 0);
    }

    const headerBuf = new ArrayBuffer(HEADER_SIZE);
    const headerU8  = new Uint8Array(headerBuf);
    const headerDV  = new DataView(headerBuf);
    const seedParts = [];

    for (let i = 0; i < NUM_SLOTS; i++) {
      const s = slots[i];
      const base = HEADER_PREFIX_SIZE + i * SLOT_SIZE;
      if (!s || !s.fwBytes) continue;

      const fwU8 = new Uint8Array(s.fwBytes);
      const info = classifyFirmware(fwU8);
      if (info.kind === 'internal') {
        throw new Error(`${s.name} is linked for internal flash (BOOT_NONE).`);
      }
      if (info.kind !== 'sram' && info.kind !== 'qspi') {
        throw new Error(`${s.name} is not a valid Daisy binary.`);
      }
      if (info.region === 'SRAM' && fwU8.byteLength > SRAM_MAX_BYTES) {
        throw new Error(`${s.name} exceeds 480 KB BOOT_SRAM limit.`);
      }
      if (info.region === 'RAM_D2' && fwU8.byteLength > RAM_D2_MAX_BYTES) {
        throw new Error(`${s.name} exceeds 256 KB RAM_D2 limit.`);
      }
      if (info.kind === 'qspi' && fwU8.byteLength > QSPI_STAGE_MAX) {
        throw new Error(`${s.name} exceeds 512 KB BOOT_QSPI window.`);
      }

      const flags = SLOT_FLAG_OCCUPIED | (info.kind === 'qspi' ? SLOT_FLAG_QSPI_XIP : 0);
      const fwCrc = crc32(fwU8);

      const pcmU8 = s.voicePcm ? new Uint8Array(s.voicePcm) : null;
      const audOff = appendBlob(pcmU8);
      const audSamples = pcmU8 ? Math.floor(pcmU8.byteLength / 2) : 0;
      const fwOff = appendBlob(fwU8);

      headerDV.setUint32(base + 0,  flags, true);
      headerDV.setUint32(base + 4,  fwOff, true);
      headerDV.setUint32(base + 8,  fwU8.byteLength, true);
      headerDV.setUint32(base + 12, fwCrc, true);
      headerDV.setUint32(base + 16, audOff, true);
      headerDV.setUint32(base + 20, audSamples, true);
      writeFixedAscii(headerU8, base + 24, 24, s.id || `slot${i}`);
      writeFixedAscii(headerU8, base + 48, 32, s.name || `Slot ${i}`);

      const sb = new Uint8Array(5);
      sb[0] = i;
      new DataView(sb.buffer).setUint32(1, fwCrc, true);
      seedParts.push(sb);
    }

    const tailPad = (4 - (payloadLen % 4)) % 4;
    if (tailPad) {
      chunks.push(new Uint8Array(tailPad).fill(0xFF));
      payloadLen += tailPad;
    }

    const totalBytes = HEADER_SIZE + payloadLen;
    if (totalBytes > PACK_BUDGET_BYTES) {
      throw new Error(`Pack exceeds safe QSPI capacity (${(totalBytes / 1048576).toFixed(2)} MB).`);
    }

    const seedLen = seedParts.reduce((a, b) => a + b.length, 0) + 4;
    const seedU8 = new Uint8Array(seedLen);
    let p = 0;
    for (const part of seedParts) { seedU8.set(part, p); p += part.length; }
    new DataView(seedU8.buffer).setUint32(p, totalBytes, true);
    const packId = crc32(seedU8);

    headerDV.setUint32(0,  PACK_MAGIC, true);
    headerDV.setUint16(4,  PACK_VERSION, true);
    headerDV.setUint8(6,   NUM_BANKS);
    headerDV.setUint8(7,   PADS_PER_BANK);
    headerDV.setUint8(8,   defaultSlot & 0xFF);
    headerDV.setUint32(12, packId, true);
    headerDV.setUint32(16, totalBytes, true);
    headerDV.setUint32(20, pmOff, true);
    headerDV.setUint32(24, pmSamples, true);
    headerDV.setUint32(28, pdOff, true);
    headerDV.setUint32(32, pdSamples, true);
    for (let b = 0; b < NUM_BANKS; b++) {
      headerDV.setUint32(36 + b * 8,     bankOffsets[b], true);
      headerDV.setUint32(36 + b * 8 + 4, bankSamples[b], true);
    }

    const hdrCrc = crc32(headerU8.subarray(0, HEADER_SIZE - 4));
    headerDV.setUint32(HEADER_SIZE - 4, hdrCrc, true);

    const out = new Uint8Array(totalBytes);
    out.set(headerU8, 0);
    let pos = HEADER_SIZE;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return { bytes: out, packId, totalBytes };
  }

  async function openDfuInterfaces(usb) {
    const list = dfu.findDeviceDfuInterfaces(usb);
    if (list.some(i => i.name == null)) {
      const tmp = new dfu.Device(usb, list[0]);
      await usb.open();
      await usb.selectConfiguration(1);
      const names = await tmp.readInterfaceNames();
      await tmp.close();
      for (const i of list) {
        if (i.name == null) {
          i.name = names[i.configuration.configurationValue][i.interface.interfaceNumber][i.alternate.alternateSetting];
        }
      }
    }
    return {
      qspiItf: list.find(i => /0x9000|0x9004/.test(i.name || '')),
      intItf:  list.find(i => /0x08000000/.test(i.name || '')),
    };
  }

  async function readTransferSize(dev) {
    let xferSize = 1024;
    const conf = dfu.parseConfigurationDescriptor(await dev.readConfigurationDescriptor(0));
    const func = conf.descriptors.find(x => x.bDescriptorType === 0x21 && 'bcdDFUVersion' in x);
    if (func && func.wTransferSize) xferSize = func.wTransferSize;
    return xferSize;
  }

  async function readDeviceInfo({ onStep } = {}) {
    if (!navigator.usb) throw new Error('WebUSB requires Chrome or Edge.');
    const usb = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0483, productId: 0xDF11 }] });
    const bootloaderVersion = `${usb.deviceVersionMajor}.${usb.deviceVersionMinor}`;
    const { qspiItf } = await openDfuInterfaces(usb);
    if (!qspiItf) {
      return {
        isMultiTouch: false,
        product: usb.productName || 'STM32 DFU',
        serial: usb.serialNumber || '',
        bootloaderVersion: null,
        hasPack: false,
        pack: null,
      };
    }

    const dev = new dfuse.Device(usb, qspiItf);
    dev.logInfo = onStep || (() => {});
    dev.logWarning = dev.logError = dev.logProgress = () => {};
    dev.startAddress = ADDR_PACK_QSPI;
    await dev.open();
    try {
      const xferSize = await readTransferSize(dev);
      const st = await dev.getStatus();
      if (st.state === dfu.dfuERROR) await dev.clearStatus();
      const blob = await dev.do_upload(xferSize, HEADER_SIZE);
      const buf = await blob.arrayBuffer();
      const pack = parsePackHeader(buf);
      return {
        isMultiTouch: true,
        product: usb.productName || 'MultiTouch Bootloader',
        serial: usb.serialNumber || '',
        bootloaderVersion,
        hasPack: !!pack,
        pack,
      };
    } finally {
      try { await dev.close(); } catch (_) {}
    }
  }

  async function flashDfuTarget({ bytes, targetAddress, expectQspi, disallowMultiTouch = false, onStep, onProgress }) {
    if (!navigator.usb) throw new Error('WebUSB requires Chrome or Edge.');
    const usb = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0483, productId: 0xDF11 }] });
    if (disallowMultiTouch && usb.serialNumber === 'MULTITOUCH-2') {
      throw new Error('This Touch 2 is running MultiTouch Bootloader — pick a pad below and click Install Firmwares instead.');
    }
    const { qspiItf, intItf } = await openDfuInterfaces(usb);

    let chosen = null;
    if (expectQspi) {
      if (!qspiItf) {
        throw new Error('Device is in Daisy ROM DFU. Install bootloader first, or hold P10 + P11 right after Reset.');
      }
      chosen = qspiItf;
    } else {
      if (!intItf || qspiItf) {
        throw new Error('Put Daisy Seed in ROM DFU: hold BOOT, tap RESET, release BOOT.');
      }
      chosen = intItf;
    }

    const dev = new dfuse.Device(usb, chosen);
    dev.logInfo = onStep || (() => {});
    dev.logWarning = dev.logError = () => {};
    dev.logProgress = onProgress || (() => {});

    const seg = dev.getSegment(targetAddress);
    if (!seg || !seg.writable) {
      throw new Error(`Address 0x${targetAddress.toString(16)} is not writable on this interface.`);
    }
    dev.startAddress = targetAddress;
    await dev.open();
    try {
      const xferSize = await readTransferSize(dev);
      const st = await dev.getStatus();
      if (st.state === dfu.dfuERROR) await dev.clearStatus();
      const rawBuf = bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      await dev.do_download(xferSize, rawBuf, true);
    } finally {
      try { await dev.close(); } catch (_) {}
    }
  }

  window.TMLPacker = {
    PACK_BUDGET_BYTES,
    ADDR_INTERNAL,
    ADDR_QSPI_SOLO,
    ADDR_PACK_QSPI,
    NUM_BANKS,
    PADS_PER_BANK,
    NUM_SLOTS,
    HEADER_SIZE,
    classifyFirmware,
    parsePackHeader,
    readDeviceInfo,
    buildPackBinary,
    flashDfuTarget,
  };
})();
