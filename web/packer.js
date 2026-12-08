/* MultiTouch — Browser 3-Bank (30-Slot) Binary Packer + WebDFU Flasher
   Matches common/pack_format.h (v2) and tools/pack_cli.py byte-for-byte. */
(() => {
  'use strict';

  const PACK_BASE_OFFSET    = 0x0C0000;
  const ADDR_INTERNAL       = 0x08000000;
  const ADDR_PACK_QSPI      = 0x900C0000;
  const PACK_MAX_END_OFFSET = 0x7D0000;
  const PACK_BUDGET_BYTES   = PACK_MAX_END_OFFSET - PACK_BASE_OFFSET; // 7,405,568 B
  const SRAM_MAX_BYTES      = 480 * 1024;
  const RAM_D2_MAX_BYTES    = 256 * 1024;
  const QSPI_STAGE_MAX      = 512 * 1024;

  const PACK_MAGIC          = 0x324C4D54; // "TML2"
  const PACK_VERSION        = 2;
  const NUM_BANKS           = 3;          // Switch A: Up=Bank 1, Center=Bank 2, Down=Bank 3
  const PADS_PER_BANK       = 10;         // P00..P09
  const NUM_SLOTS           = NUM_BANKS * PADS_PER_BANK; // 30 slots
  const HEADER_PREFIX_SIZE  = 64;
  const SLOT_SIZE           = 80;
  const HEADER_SIZE         = HEADER_PREFIX_SIZE + NUM_SLOTS * SLOT_SIZE + 4; // 2,468 B

  const SLOT_FLAG_OCCUPIED  = 1 << 0;
  const SLOT_FLAG_QSPI_XIP  = 1 << 1;

  // IEEE 802.3 CRC-32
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

  // Classify Cortex-M7 vector table: returns 'sram' | 'qspi' | 'internal' | 'unknown'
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

  // Builds the complete contiguous 3-bank QSPI pack Uint8Array starting at 0x900C0000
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

      const bankNum = Math.floor(i / PADS_PER_BANK) + 1;
      const padNum  = i % PADS_PER_BANK;
      const slotLbl = `Bank ${bankNum} P0${padNum}`;

      const fwU8 = new Uint8Array(s.fwBytes);
      const info = classifyFirmware(fwU8);
      if (info.kind === 'internal') {
        throw new Error(`${slotLbl} (${s.name}) is linked for internal flash (BOOT_NONE). Compile with APP_TYPE=BOOT_SRAM.`);
      }
      if (info.kind !== 'sram' && info.kind !== 'qspi') {
        throw new Error(`${slotLbl} (${s.name}) is not a valid Daisy BOOT_SRAM or BOOT_QSPI binary.`);
      }
      if (info.region === 'SRAM' && fwU8.byteLength > SRAM_MAX_BYTES) {
        throw new Error(`${slotLbl} (${s.name}) exceeds 480 KB BOOT_SRAM limit.`);
      }
      if (info.region === 'RAM_D2' && fwU8.byteLength > RAM_D2_MAX_BYTES) {
        throw new Error(`${slotLbl} (${s.name}) exceeds 256 KB RAM_D2 limit.`);
      }
      if (info.kind === 'qspi' && fwU8.byteLength > QSPI_STAGE_MAX) {
        throw new Error(`${slotLbl} (${s.name}) exceeds 512 KB BOOT_QSPI staging window.`);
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
      throw new Error(`Pack size (${(totalBytes / 1048576).toFixed(2)} MB) exceeds safe 7.06 MB QSPI budget.`);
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

  // Transcode any browser-decodable audio file (.wav, .mp3, .m4a) to 24 kHz 16-bit mono PCM
  async function decodeAudioTo24kPcm(arrayBuffer) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const length = Math.max(1, Math.ceil(decoded.duration * 24000));
      const offline = new OfflineAudioContext(1, length, 24000);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start(0);
      const rendered = await offline.startRendering();
      const ch = rendered.getChannelData(0);
      const pcm = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
      return pcm.buffer;
    } finally {
      ctx.close();
    }
  }

  let activeAudioCtx = null;
  async function playPcm24k(pcmBuffer) {
    if (!pcmBuffer || !pcmBuffer.byteLength) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!activeAudioCtx) activeAudioCtx = new AudioCtx();
    if (activeAudioCtx.state === 'suspended') await activeAudioCtx.resume();
    const samples = new Int16Array(pcmBuffer);
    const audioBuf = activeAudioCtx.createBuffer(1, samples.length, 24000);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;
    const src = activeAudioCtx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(activeAudioCtx.destination);
    src.start();
  }

  async function flashDfuTarget({ bytes, targetAddress, expectQspi, onStep, onProgress }) {
    if (!navigator.usb) throw new Error('WebUSB is not available in this browser (use Chrome, Edge, or Brave).');
    const usb = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0483, productId: 0xDF11 }] });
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
    const qspiItf = list.find(i => /0x9000|0x9004/.test(i.name || ''));
    const intItf  = list.find(i => /0x08000000/.test(i.name || ''));

    let chosen = null;
    if (expectQspi) {
      if (!qspiItf) {
        throw new Error(
          'Daisy is currently in ST ROM DFU mode (internal flash). ' +
          'Install the MultiTouch Bootloader in Step 1 first — or if installed, hold P10 + P11 on Reset, then hold P10 for 2s to enter QSPI Update Mode.'
        );
      }
      chosen = qspiItf;
    } else {
      if (!intItf || qspiItf) {
        throw new Error(
          'To install the MultiTouch Bootloader to internal flash (0x08000000), put Daisy Seed in ST ROM DFU mode: ' +
          'hold BOOT on Daisy Seed, tap RESET, then release BOOT.'
        );
      }
      chosen = intItf;
    }

    const dev = new dfuse.Device(usb, chosen);
    dev.logInfo = onStep || (() => {});
    dev.logWarning = dev.logError = () => {};
    dev.logProgress = onProgress || (() => {});

    const seg = dev.getSegment(targetAddress);
    if (!seg || !seg.writable) {
      throw new Error(`Device does not expose 0x${targetAddress.toString(16)} as writable.`);
    }
    dev.startAddress = targetAddress;
    await dev.open();
    try {
      let xferSize = 1024;
      const conf = dfu.parseConfigurationDescriptor(await dev.readConfigurationDescriptor(0));
      const func = conf.descriptors.find(x => x.bDescriptorType === 0x21 && 'bcdDFUVersion' in x);
      if (func && func.wTransferSize) xferSize = func.wTransferSize;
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
    ADDR_PACK_QSPI,
    NUM_BANKS,
    PADS_PER_BANK,
    NUM_SLOTS,
    HEADER_SIZE,
    classifyFirmware,
    buildPackBinary,
    decodeAudioTo24kPcm,
    playPcm24k,
    flashDfuTarget,
  };
})();
