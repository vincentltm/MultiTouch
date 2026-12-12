/* MultiTouch + Community Projects unified UI (zero bloat, no audio preview) */
(() => {
  'use strict';

  const BANKS = [
    { idx: 0, letter: 'A', label: 'Bank A · Official (Up)' },
    { idx: 1, letter: 'B', label: 'Bank B · Residency 2026 (Center)' },
    { idx: 2, letter: 'C', label: 'Bank C · Community (Down)' },
  ];

  // Fill order: Middle row (P03..P07) -> Bottom row (P08..P09) -> Top row (P00, P01 second-last, P02)
  const PAD_FILL_ORDER = [3, 4, 5, 6, 7, 8, 9, 0, 1, 2];

  const COLLECTIONS = [
    { id: 'official',  title: 'Official Synthux', lead: 'Official Synthux Academy instruments for Synthux Touch II.' },
    { id: 'residency', title: 'Residency 2026',   lead: 'Eight Synthux Touch II firmwares from Cohort #02 of the Synthux Residency.', link: { label: 'Residency 2026 showcase ↗', url: 'https://synthux-academy.github.io/residency-2026/' } },
    { id: 'community', title: 'Community',        lead: 'Independent Synthux Touch II instruments built by the Synthux community.' },
  ];

  const TAG_LABELS = { fx: 'FX', midi: 'MIDI' };
  const tagLabel = (t) => TAG_LABELS[t] || (t[0].toUpperCase() + t.slice(1));
  const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  const state = {
    catalog: null,
    currentBank: 0,
    selectedPad: 3,
    defaultSlot: 3,
    slots: Array(TMLPacker.NUM_SLOTS).fill(null),
    assetCache: new Map(),
    promptMenuPcm: null,
    promptDfuPcm: null,
    promptBanksPcm: [null, null, null],
    bootloaderBytes: null,
    tab: 'all',
    tags: new Set(),
    search: '',
    soloInst: null,
    pickerSlot: 3,
    deviceBootVersion: null,
    deviceSlots: Array(TMLPacker.NUM_SLOTS).fill(null),
  };

  const q = (sel) => document.querySelector(sel);
  const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const gSlot = (b = state.currentBank, p = state.selectedPad) => b * TMLPacker.PADS_PER_BANK + p;

  const fetchBuf = async (url) => {
    const r = await fetch(url);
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

  async function assignToSlot(slotIdx, inst, advance = true) {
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
    if (advance) {
      const base = state.currentBank * 10;
      const curPos = PAD_FILL_ORDER.indexOf(state.selectedPad);
      for (let i = 1; i <= 10; i++) {
        const nextPad = PAD_FILL_ORDER[(curPos + i) % 10];
        if (!state.slots[base + nextPad]) {
          state.selectedPad = nextPad;
          break;
        }
      }
      renderMultiTouch();
      renderDirectory();
    }
  }

  // Bank A = Official, Bank B = Residency, Bank C = Community (starting in middle row P03..P07)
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
        jobs.push(assignToSlot(bankIdx * 10 + PAD_FILL_ORDER[offset], inst, false));
      });
    });
    await Promise.all(jobs);
    state.currentBank = 0;
    state.selectedPad = PAD_FILL_ORDER[0];
    state.defaultSlot = PAD_FILL_ORDER[0];
    renderAll();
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

  function renderMultiTouch() {
    const { count, totalKb } = packSummary();
    const sizeText = `${(totalKb / 1024).toFixed(1)} MB`;
    q('#mtSummary').textContent = `${count} instruments · ${sizeText}`;
    q('#dlgPackSize').textContent = sizeText;
    q('#btnDownloadPack').disabled = count === 0;
    q('#btnFlashMulti').disabled = count === 0;
    q('#btnFlashFirmwares').disabled = count === 0;

    // Switch A bank tabs
    const bankWrap = q('#bankTabs');
    bankWrap.replaceChildren(...BANKS.map(b => {
      const n = state.slots.slice(b.idx * 10, b.idx * 10 + 10).filter(Boolean).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab';
      btn.setAttribute('aria-pressed', String(state.currentBank === b.idx));
      btn.textContent = `${b.label} (${n}/10)`;
      btn.onclick = () => {
        state.currentBank = b.idx;
        renderMultiTouch();
        renderDirectory();
      };
      return btn;
    }));

    // 10 pads arranged like the Touch 2 surface: Top (P00, P01/RST, P02), Mid (P03..P07), Bot (P08, P09)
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
          renderMultiTouch();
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

  function matches(inst, override = {}) {
    const tab = override.tab !== undefined ? override.tab : state.tab;
    const tags = override.tags !== undefined ? override.tags : state.tags;
    const search = override.search !== undefined ? override.search : state.search;
    if (tab !== 'all' && inst.collection !== tab) return false;
    if (tags.size && !(inst.tags || []).some(t => tags.has(t))) return false;
    if (search) {
      const hay = fold(`${inst.name} ${inst.description} ${inst.author?.name || ''}`);
      if (!hay.includes(fold(search))) return false;
    }
    return true;
  }

  function renderFilters() {
    if (!state.catalog) return;
    const list = state.catalog.instruments;
    const tabs = [
      { id: 'all', label: 'All' },
      { id: 'official', label: 'Official' },
      { id: 'residency', label: 'Residency 2026' },
      { id: 'community', label: 'Community' },
    ];
    q('#collectionTabs').replaceChildren(...tabs.map(t => {
      const n = list.filter(i => matches(i, { tab: t.id })).length;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tab';
      b.setAttribute('aria-pressed', String(state.tab === t.id));
      b.textContent = `${t.label} (${n})`;
      b.onclick = () => { state.tab = t.id; renderAll(); };
      return b;
    }));

    const allTags = [...new Set(list.flatMap(i => i.tags || []))].sort();
    q('#tagPills').replaceChildren(...allTags.map(tg => {
      const n = list.filter(i => matches(i, { tags: new Set([tg]) })).length;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill';
      b.setAttribute('aria-pressed', String(state.tags.has(tg)));
      b.textContent = `${tagLabel(tg)} (${n})`;
      b.onclick = () => {
        if (state.tags.has(tg)) state.tags.delete(tg);
        else state.tags.add(tg);
        renderAll();
      };
      return b;
    }));

    const shown = list.filter(i => matches(i)).length;
    q('#filterStatus').textContent = shown === list.length ? `${list.length} projects` : `Showing ${shown} of ${list.length} projects`;
    q('#noMatch').hidden = shown > 0;
  }

  function makeCard(inst) {
    const li = document.createElement('li');
    li.className = 'card';
    const authorUrl = inst.author?.url || '';
    const hasManualSite = authorUrl && !/^https?:\/\/(github\.com|codeberg\.org)\/[^/]+\/?$/i.test(authorUrl);
    const authorHtml = authorUrl
      ? `<a href="${esc(authorUrl)}" target="_blank" rel="noopener noreferrer">${esc(inst.author.name)}</a>`
      : esc(inst.author?.name || '');
    const canSolo = Boolean(inst.solo_bin || inst.firmware_ready);
    const platBadge = inst.platform && inst.platform !== 'touch' ? `<span class="badge">${esc(inst.platform)}</span>` : '';

    li.innerHTML = `
      <h3 class="card-title"><a class="card-link" href="${esc(inst.repo)}" target="_blank" rel="noopener noreferrer">${esc(inst.name)}</a>${platBadge}</h3>
      <p class="card-creator">${authorHtml}</p>
      <p class="card-desc">${esc(inst.description)}</p>
      <ul class="tags">${(inst.tags || []).map(t => `<li>${esc(tagLabel(t))}</li>`).join('')}</ul>
      <div class="flash-row">
        ${canSolo ? `<button type="button" class="btn-outline btn-flash btn-solo">Upload to device</button>` : ''}
        <a class="btn-outline btn-flash" href="${esc(inst.repo)}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
        ${hasManualSite ? `<a class="btn-outline btn-flash" href="${esc(authorUrl)}" target="_blank" rel="noopener noreferrer">Manual ↗</a>` : ''}
      </div>
    `;
    const soloBtn = li.querySelector('.btn-solo');
    if (soloBtn) soloBtn.onclick = () => openSoloDialog(inst);
    return li;
  }

  function renderDirectory() {
    if (!state.catalog) return;
    const wrap = q('#directorySections');
    wrap.replaceChildren();

    for (const col of COLLECTIONS) {
      const items = state.catalog.instruments.filter(i => i.collection === col.id && matches(i));
      if (!items.length) continue;
      const sec = document.createElement('section');
      sec.className = 'panel';
      sec.innerHTML = `
        <div class="collection-head">
          <h2>${esc(col.title)}</h2>
          ${col.link ? `<a class="btn-outline" href="${esc(col.link.url)}" target="_blank" rel="noopener noreferrer">${esc(col.link.label)}</a>` : ''}
          <p class="lead">${esc(col.lead)}</p>
        </div>
        <ul class="instrument-grid"></ul>
      `;
      sec.querySelector('.instrument-grid').append(...items.map(makeCard));
      wrap.append(sec);
    }
  }

  function renderAll() {
    renderMultiTouch();
    renderFilters();
    renderDirectory();
  }

  function buildPack() {
    const custom = state.slots.find(s => s && !s.fwBytes);
    if (custom) {
      throw new Error(`"${custom.name}" was loaded from the device — load its .bin file or clear that pad before flashing.`);
    }
    const first = state.slots.findIndex(Boolean);
    if (first === -1) throw new Error('No slots assigned.');
    return TMLPacker.buildPackBinary({
      slots: state.slots,
      defaultSlot: state.slots[state.defaultSlot] ? state.defaultSlot : first,
      promptMenuPcm: state.promptMenuPcm,
      promptDfuPcm: state.promptDfuPcm,
      promptBanksPcm: state.promptBanksPcm,
    });
  }

  function openMultiDialog() {
    q('#dlgTitle').textContent = 'MultiTouch Bootloader';
    q('#dlgMultiBody').hidden = false;
    q('#dlgSoloBody').hidden = true;
    q('#statusBoot').textContent = '';
    q('#statusPack').textContent = '';
    const latestBoot = state.catalog?.bootloader?.version || '2.2';
    if (state.deviceBootVersion) {
      q('#dlgBootVerNote').textContent = state.deviceBootVersion === latestBoot
        ? `— v${state.deviceBootVersion} installed (up to date)`
        : `— v${state.deviceBootVersion} installed (v${latestBoot} available)`;
    } else {
      q('#dlgBootVerNote').textContent = '';
    }
    q('#flashDialog').showModal();
  }

  async function openSoloDialog(inst) {
    state.soloInst = inst;
    q('#dlgTitle').textContent = `Upload to device · ${inst.name}`;
    q('#dlgMultiBody').hidden = true;
    q('#dlgSoloBody').hidden = false;
    q('#statusSolo').textContent = '';
    q('#btnFlashSolo').disabled = false;
    const repoLink = `<a href="${esc(inst.repo)}" target="_blank" rel="noopener noreferrer">GitHub &amp; manual ↗</a>`;
    const soloKind = inst.solo_kind || (inst.solo_bin ? 'internal' : inst.firmware_kind);
    const verLabel = [inst.solo_filename, inst.solo_version].filter(Boolean).join(' · ');
    const verHtml = verLabel ? `<code>${esc(verLabel)}</code><br>` : '';
    if (soloKind === 'internal') {
      q('#soloHead').innerHTML = `<strong>Author release · Standard Daisy Web DFU</strong>`;
      q('#soloDesc').innerHTML =
        `${verHtml}Hold <strong>BOOT</strong>, tap <strong>RESET</strong>, release <strong>BOOT</strong>, then click <strong>Connect and flash</strong>. <em>(Flashes internal flash; replaces MultiTouch Bootloader if installed.)</em> · ${repoLink}`;
    } else {
      q('#soloHead').innerHTML = `<strong>Author release · Daisy QSPI Bootloader</strong>`;
      q('#soloDesc').innerHTML =
        `${verHtml}Uses Daisy's QSPI Bootloader (tap <strong>RESET</strong>, press <strong>BOOT</strong> while the LED pulses), or load onto a pad in <strong>MultiTouch Bootloader</strong> below. · ${repoLink}`;
    }
    q('#flashDialog').showModal();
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
          await assignToSlot(state.pickerSlot, inst, false);
          renderMultiTouch();
          q('#padDialog').close();
        };
        grid.append(btn);
      }
      wrap.append(group);
    }
    q('#padDialog').showModal();
  }

  function wireEvents() {
    q('#searchInput').oninput = (e) => {
      state.search = e.target.value.trim();
      renderFilters();
      renderDirectory();
    };
    q('#btnClearFilters').onclick = () => {
      state.tags.clear();
      state.search = '';
      q('#searchInput').value = '';
      renderAll();
    };
    q('#btnClearAll').onclick = () => {
      state.slots.fill(null);
      renderMultiTouch();
    };
    q('#btnCheckDevice').onclick = async () => {
      const barWrap = q('#mtDeviceBar');
      const st = q('#mtDeviceStatus');
      barWrap.hidden = false;
      barWrap.className = 'mt-device-bar';
      st.className = 'status';
      st.textContent = 'Connecting to Touch II…';
      try {
        const info = await TMLPacker.readDeviceInfo({ onStep: (t) => { st.textContent = t; } });
        if (!info.isMultiTouch) {
          state.deviceBootVersion = null;
          state.deviceSlots.fill(null);
          barWrap.className = 'mt-device-bar warn';
          st.textContent = 'Daisy Seed ROM Bootloader detected — click Install MultiTouch Bootloader to set up.';
          return;
        }
        const latestBoot = state.catalog?.bootloader?.version || '2.2';
        state.deviceBootVersion = info.bootloaderVersion;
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
            loadJobs.push(assignToSlot(ds.slot, inst, false));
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
        renderMultiTouch();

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
          st.textContent = err.message || 'Could not read Touch II.';
        }
      }
    };
    q('#btnResetDefault').onclick = () => loadDefaultBanks();

    q('#padDlgClose').onclick = () => q('#padDialog').close();
    q('#btnPadClear').onclick = () => {
      state.slots[state.pickerSlot] = null;
      renderMultiTouch();
      q('#padDialog').close();
    };

    q('#inputCustomBin').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const buf = await f.arrayBuffer();
      const info = TMLPacker.classifyFirmware(buf);
      if (info.kind !== 'sram' && info.kind !== 'qspi') {
        q('#padDlgStatus').textContent = `${f.name} is not a valid Touch II boot firmware.`;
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
      renderMultiTouch();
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
        st.textContent = 'Firmwares installed. Touch II is rebooting.';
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

    q('#btnFlashMulti').onclick = openMultiDialog;
    q('#btnFlashFirmwares').onclick = () => flashPackUi(q('#mtDeviceStatus'), q('#progInlinePack'), q('#mtDeviceBar'));
    q('#dlgClose').onclick = () => q('#flashDialog').close();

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

    q('#btnFlashPack').onclick = () => flashPackUi(q('#statusPack'), q('#progPack'));

    q('#btnGoToMulti').onclick = () => {
      q('#flashDialog').close();
      q('#multitouch').scrollIntoView({ behavior: 'smooth' });
    };

    q('#btnFlashSolo').onclick = async () => {
      const inst = state.soloInst;
      const st = q('#statusSolo'), bar = q('#progSolo');
      if (!inst) return;
      st.className = 'status';
      try {
        bar.hidden = false; bar.value = 0;
        const binPath = inst.solo_bin || inst.firmware_bin;
        const soloKind = inst.solo_kind || (inst.solo_bin ? 'internal' : inst.firmware_kind);
        const isInternal = soloKind === 'internal';
        const soloBytes = await fetchBuf(binPath);
        await TMLPacker.flashDfuTarget({
          bytes: soloBytes,
          targetAddress: isInternal ? TMLPacker.ADDR_INTERNAL : TMLPacker.ADDR_QSPI_SOLO,
          expectQspi: !isInternal,
          disallowMultiTouch: !isInternal,
          onStep: (t) => { st.textContent = t; },
          onProgress: (d, tot) => { if (tot) bar.value = d / tot; },
        });
        st.className = 'status ok';
        st.textContent = `Flashed ${inst.name}.`;
      } catch (err) {
        if (err?.name !== 'NotFoundError') { st.className = 'status err'; st.textContent = err.message; }
      } finally { bar.hidden = true; }
    };
  }

  async function init() {
    loadWordmark();
    wireEvents();
    const r = await fetch('catalog/catalog.json');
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

  init();
})();
