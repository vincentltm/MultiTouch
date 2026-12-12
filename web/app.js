/* MultiTouch Bootloader standalone configurator and WebUSB pack flasher */
(() => {
  'use strict';

  const BANKS = [
    { idx: 0, letter: 'A', label: 'Bank A · Official (Up)' },
    { idx: 1, letter: 'B', label: 'Bank B · Residency 2026 (Center)' },
    { idx: 2, letter: 'C', label: 'Bank C · Community (Down)' },
  ];

  // Fill order: Middle row (P03..P07) -> Bottom row (P08..P09) -> Top row (P00, P01, P02)
  const PAD_FILL_ORDER = [3, 4, 5, 6, 7, 8, 9, 0, 1, 2];

  const COLLECTIONS = [
    { id: 'official',  title: 'Official Synthux' },
    { id: 'residency', title: 'Residency 2026' },
    { id: 'community', title: 'Community' },
  ];

  const state = {
    catalog: null,
    currentBank: 0,
    defaultSlot: 3,
    slots: Array(TMLPacker.NUM_SLOTS).fill(null),
    assetCache: new Map(),
    promptMenuPcm: null,
    promptDfuPcm: null,
    promptBanksPcm: [null, null, null],
    bootloaderBytes: null,
    pickerSlot: 3,
    deviceSlots: Array(TMLPacker.NUM_SLOTS).fill(null),
  };

  const q = (sel) => document.querySelector(sel);
  const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const gSlot = (b = state.currentBank, p = 3) => b * TMLPacker.PADS_PER_BANK + p;

  const fetchBuf = async (url) => {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`${url} (${r.status})`);
    return r.arrayBuffer();
  };

  async function loadWordmark() {
    try {
      const r = await fetch('wordmark.svg');
      if (r.ok) {
        const svg = await r.text();
        if (svg.includes('<svg')) q('#wordmarkMount').innerHTML = svg;
      }
    } catch (_) {}
  }

  async function loadAssets(inst) {
    if (state.assetCache.has(inst.id)) return state.assetCache.get(inst.id);
    const [fwBytes, voicePcm] = await Promise.all([
      fetchBuf(inst.firmware_bin),
      inst.voice_pcm ? fetchBuf(inst.voice_pcm) : Promise.resolve(null),
    ]);
    const info = TMLPacker.classifyFirmware(fwBytes);
    const cached = { fwBytes, voicePcm, info };
    state.assetCache.set(inst.id, cached);
    return cached;
  }

  async function assignToSlot(slotIdx, inst) {
    if (!inst.firmware_ready) return;
    const { fwBytes, voicePcm, info } = await loadAssets(inst);
    state.slots[slotIdx] = {
      id: inst.id,
      name: inst.name,
      mode: info.kind,
      region: info.region,
      fwBytes,
      fwSize: fwBytes.byteLength,
      voicePcm,
    };
  }

  async function loadDefaultBanks() {
    if (!state.catalog) return;
    state.slots.fill(null);
    const byCol = [
      state.catalog.instruments.filter(i => i.firmware_ready && i.collection === 'official'),
      state.catalog.instruments.filter(i => i.firmware_ready && i.collection === 'residency'),
      state.catalog.instruments.filter(i => i.firmware_ready && i.collection === 'community'),
    ];
    const jobs = [];
    byCol.forEach((list, bankIdx) => {
      list.slice(0, 10).forEach((inst, offset) => {
        jobs.push(assignToSlot(bankIdx * 10 + PAD_FILL_ORDER[offset], inst));
      });
    });
    await Promise.all(jobs);
    state.currentBank = 0;
    state.defaultSlot = PAD_FILL_ORDER[0];
    render();
  }

  function packSummary() {
    let fw = 0, audio = (state.promptMenuPcm?.byteLength || 0) + (state.promptDfuPcm?.byteLength || 0), count = 0;
    for (const bp of state.promptBanksPcm) audio += (bp?.byteLength || 0);
    for (const s of state.slots) {
      if (!s) continue;
      count++;
      fw += s.fwSize;
      audio += s.voicePcm?.byteLength || 0;
    }
    const total = count ? (TMLPacker.HEADER_SIZE + fw + audio) : 0;
    return { count, totalKb: Math.round(total / 1024) };
  }

  function render() {
    const { count, totalKb } = packSummary();
    const sizeText = `${(totalKb / 1024).toFixed(1)} MB`;
    q('#mtSummary').textContent = `${count} instruments · ${sizeText}`;
    q('#dlgPackSize').textContent = sizeText;
    q('#btnDownloadPack').disabled = count === 0;
    q('#btnFlashPack').disabled = count === 0;
    q('#btnFlashFirmwares').disabled = count === 0;

    q('#bankTabs').replaceChildren(...BANKS.map(b => {
      const n = state.slots.slice(b.idx * 10, b.idx * 10 + 10).filter(Boolean).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab';
      btn.setAttribute('aria-pressed', String(state.currentBank === b.idx));
      btn.textContent = `${b.label} (${n}/10)`;
      btn.onclick = () => {
        state.currentBank = b.idx;
        render();
      };
      return btn;
    }));

    const makePadEl = (pad) => {
      const idx = gSlot(state.currentBank, pad);
      const s = state.slots[idx];
      const devS = state.deviceSlots[idx];
      const instMeta = s && state.catalog ? state.catalog.instruments.find(i => i.id === s.id) : null;
      const latestCrc = instMeta?.crc32 ? (parseInt(instMeta.crc32, 16) >>> 0) : null;
      const hasUpdate = !!(devS && latestCrc != null && devS.fwCrc32 !== latestCrc);
      const div = document.createElement('div');
      div.className = `mt-pad${s ? '' : ' empty'}`;
      div.tabIndex = 0;
      div.setAttribute('role', 'button');
      div.innerHTML = `
        <div class="mt-pad-top">
          <span>P0${pad}${state.defaultSlot === idx && s ? ' · DEF' : ''}${hasUpdate ? ' · UPD' : ''}</span>
          ${s ? `<button type="button" class="mt-pad-clear" title="Clear pad (no firmware)">×</button>` : ''}
        </div>
        <div class="mt-pad-name">${s ? esc(s.name) : 'Empty'}</div>
      `;
      div.onclick = (e) => {
        if (e.target.closest('.mt-pad-clear')) {
          e.stopPropagation();
          state.slots[idx] = null;
          render();
          return;
        }
        openPadDialog(state.currentBank, pad);
      };
      return div;
    };

    const rowTop = document.createElement('div');
    rowTop.className = 'mt-row-top';
    [0, 1, 2].forEach(p => rowTop.append(makePadEl(p)));

    const rowMid = document.createElement('div');
    rowMid.className = 'mt-row-mid';
    [3, 4, 5, 6, 7].forEach(p => rowMid.append(makePadEl(p)));

    const rowBot = document.createElement('div');
    rowBot.className = 'mt-row-bot';
    [8, 9].forEach(p => rowBot.append(makePadEl(p)));

    q('#mtPads').replaceChildren(rowTop, rowMid, rowBot);
  }

  function buildPack() {
    const missing = state.slots.find(s => s && !s.fwBytes);
    if (missing) {
      throw new Error(`"${missing.name}" came from the device. Pick a firmware or load a custom .bin before flashing.`);
    }
    if (!state.slots[state.defaultSlot]) {
      const first = state.slots.findIndex(Boolean);
      if (first >= 0) state.defaultSlot = first;
    }
    return TMLPacker.buildPackBinary({
      slots: state.slots,
      defaultSlot: state.defaultSlot,
      promptMenuPcm: state.promptMenuPcm,
      promptDfuPcm: state.promptDfuPcm,
      promptBanksPcm: state.promptBanksPcm,
    });
  }

  function openPadDialog(bankIdx, pad) {
    if (!state.catalog) return;
    state.pickerSlot = gSlot(bankIdx, pad);
    const current = state.slots[state.pickerSlot];
    q('#padDlgTitle').textContent = `Bank ${BANKS[bankIdx].letter} · P0${pad}`;
    q('#padDlgStatus').textContent = '';

    const wrap = q('#padPickerList');
    wrap.replaceChildren();
    for (const col of COLLECTIONS) {
      const items = state.catalog.instruments.filter(i => i.firmware_ready && i.collection === col.id);
      if (!items.length) continue;
      const group = document.createElement('div');
      group.className = 'pad-picker-group';
      group.innerHTML = `<h4>${esc(col.title)}</h4><div class="pad-picker-grid"></div>`;
      const grid = group.querySelector('.pad-picker-grid');
      for (const inst of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `pad-choice${current?.id === inst.id ? ' active' : ''}`;
        btn.textContent = inst.name;
        btn.onclick = async () => {
          btn.disabled = true;
          await assignToSlot(state.pickerSlot, inst);
          render();
          q('#padDialog').close();
        };
        grid.append(btn);
      }
      wrap.append(group);
    }
    q('#padDialog').showModal();
  }

  function wireEvents() {
    q('#btnClearAll').onclick = () => {
      state.slots.fill(null);
      render();
    };
    q('#btnResetDefault').onclick = () => loadDefaultBanks();

    q('#btnCheckDevice').onclick = async () => {
      const barWrap = q('#mtDeviceBar');
      const st = q('#mtDeviceStatus');
      barWrap.hidden = false;
      barWrap.className = 'mt-device-bar';
      st.className = 'status';
      st.textContent = 'Connecting…';
      try {
        const info = await TMLPacker.readDeviceInfo({ onStep: (t) => { st.textContent = t; } });
        if (!info.isMultiTouch) {
          state.deviceSlots.fill(null);
          barWrap.className = 'mt-device-bar warn';
          st.textContent = 'Daisy Seed ROM Bootloader detected — click Install Bootloader to set up.';
          return;
        }
        const latestBoot = state.catalog?.bootloader?.version || '2.2';
        state.deviceSlots.fill(null);
        const bootOk = info.bootloaderVersion === latestBoot;
        const bootMsg = bootOk
          ? `MultiTouch Bootloader v${info.bootloaderVersion} (up to date)`
          : `MultiTouch Bootloader v${info.bootloaderVersion} (update available → v${latestBoot})`;

        if (!info.hasPack) {
          barWrap.className = 'mt-device-bar warn';
          st.textContent = `${bootMsg} · No instrument pack installed yet.`;
          return;
        }

        state.slots.fill(null);
        state.defaultSlot = info.pack.defaultSlot;
        let updates = 0;
        let customCount = 0;
        const loadJobs = [];
        for (const ds of info.pack.slots) {
          state.deviceSlots[ds.slot] = ds;
          const inst = state.catalog?.instruments.find(i => i.id === ds.id);
          if (inst && inst.firmware_ready) {
            const catCrc = inst.crc32 ? (parseInt(inst.crc32, 16) >>> 0) : null;
            if (catCrc != null && catCrc !== ds.fwCrc32) updates++;
            loadJobs.push(assignToSlot(ds.slot, inst));
          } else {
            customCount++;
            state.slots[ds.slot] = {
              id: ds.id,
              name: `${ds.name} (custom)`,
              mode: ds.isQspiXip ? 'qspi' : 'sram',
              fwBytes: null,
              fwSize: ds.fwSize,
              voicePcm: null,
            };
          }
        }
        await Promise.all(loadJobs);
        render();

        const parts = [bootMsg, `${info.pack.slots.length} instruments on device`];
        if (updates > 0) parts.push(`${updates} firmware update${updates > 1 ? 's' : ''} available`);
        else parts.push('all catalog firmwares up to date');
        if (customCount > 0) parts.push(`${customCount} custom .bin (re-select before flashing)`);
        barWrap.className = `mt-device-bar ${bootOk && updates === 0 ? 'ok' : 'warn'}`;
        st.textContent = parts.join(' · ');
      } catch (err) {
        if (err?.name === 'NotFoundError') {
          barWrap.hidden = true;
        } else {
          barWrap.className = 'mt-device-bar err';
          st.textContent = err.message || 'Could not read device.';
        }
      }
    };

    q('#padDlgClose').onclick = () => q('#padDialog').close();
    q('#btnPadClear').onclick = () => {
      state.slots[state.pickerSlot] = null;
      render();
      q('#padDialog').close();
    };
    q('#inputCustomBin').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const buf = await f.arrayBuffer();
      const info = TMLPacker.classifyFirmware(buf);
      if (info.kind !== 'sram' && info.kind !== 'qspi') {
        q('#padDlgStatus').textContent = `${f.name} is not a valid Touch 2 firmware.`;
        return;
      }
      const name = f.name.replace(/\.bin$/i, '').slice(0, 31);
      state.slots[state.pickerSlot] = {
        id: name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 23) || `slot${state.pickerSlot}`,
        name,
        mode: info.kind,
        region: info.region,
        fwBytes: buf,
        fwSize: buf.byteLength,
        voicePcm: null,
      };
      render();
      q('#padDialog').close();
    };

    q('#btnDownloadPack').onclick = () => {
      const res = buildPack();
      const url = URL.createObjectURL(new Blob([res.bytes], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'multitouch_pack.bin';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    };

    async function flashPackUi(st, bar, container = null) {
      if (container) {
        container.hidden = false;
        container.className = 'mt-device-bar';
      }
      st.className = 'status';
      try {
        const packed = buildPack();
        bar.hidden = false; bar.value = 0;
        await TMLPacker.flashDfuTarget({
          bytes: packed.bytes,
          targetAddress: TMLPacker.ADDR_PACK_QSPI,
          expectQspi: true,
          onStep: (t) => { st.textContent = t; },
          onProgress: (d, tot) => { if (tot) bar.value = d / tot; },
        });
        if (container) container.className = 'mt-device-bar ok';
        st.className = 'status ok';
        st.textContent = 'Firmwares installed. Device is rebooting.';
      } catch (err) {
        if (err?.name === 'NotFoundError') {
          if (container) container.hidden = true;
        } else {
          if (container) container.className = 'mt-device-bar err';
          st.className = 'status err';
          st.textContent = err.message;
        }
      } finally { bar.hidden = true; }
    }

    q('#btnFlashMulti').onclick = () => {
      const bootVer = state.catalog?.bootloader?.version ? `(v${state.catalog.bootloader.version})` : '';
      q('#dlgBootVerNote').textContent = bootVer;
      q('#statusBoot').textContent = '';
      q('#statusPack').textContent = '';
      q('#flashDialog').showModal();
    };
    q('#btnFlashFirmwares').onclick = () => flashPackUi(q('#mtDeviceStatus'), q('#progInlinePack'), q('#mtDeviceBar'));
    q('#dlgClose').onclick = () => q('#flashDialog').close();
    q('#btnFlashPack').onclick = () => flashPackUi(q('#statusPack'), q('#progPack'));

    q('#btnFlashBoot').onclick = async () => {
      const st = q('#statusBoot'), bar = q('#progBoot');
      st.className = 'status';
      try {
        if (!state.bootloaderBytes) state.bootloaderBytes = await fetchBuf('multitouch_boot.bin');
        bar.hidden = false; bar.value = 0;
        await TMLPacker.flashDfuTarget({
          bytes: state.bootloaderBytes,
          targetAddress: TMLPacker.ADDR_INTERNAL,
          expectQspi: false,
          onStep: (t) => { st.textContent = t; },
          onProgress: (d, tot) => { if (tot) bar.value = d / tot; },
        });
        st.className = 'status ok';
        st.textContent = 'MultiTouch Bootloader installed. Wait a moment for Update Mode, then click Install Firmwares below.';
      } catch (err) {
        if (err?.name !== 'NotFoundError') { st.className = 'status err'; st.textContent = err.message; }
      } finally { bar.hidden = true; }
    };
  }

  async function init() {
    loadWordmark();
    wireEvents();
    const r = await fetch('catalog/catalog.json', { cache: 'no-store' });
    state.catalog = await r.json();
    const pr = state.catalog.prompts || {};
    [state.promptMenuPcm, state.promptDfuPcm, state.promptBanksPcm[0], state.promptBanksPcm[1], state.promptBanksPcm[2]] =
      await Promise.all([
        pr.menu?.pcm  ? fetchBuf(pr.menu.pcm).catch(() => null)  : null,
        pr.dfu?.pcm   ? fetchBuf(pr.dfu.pcm).catch(() => null)   : null,
        pr.bank1?.pcm ? fetchBuf(pr.bank1.pcm).catch(() => null) : null,
        pr.bank2?.pcm ? fetchBuf(pr.bank2.pcm).catch(() => null) : null,
        pr.bank3?.pcm ? fetchBuf(pr.bank3.pcm).catch(() => null) : null,
      ]);
    await loadDefaultBanks();
  }

  init().catch(err => {
    const el = q('#mtSummary');
    if (el) el.textContent = `Load error: ${err.message}`;
  });
})();
