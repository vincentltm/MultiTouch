/* MultiTouch — Interactive 3-Bank (30-Slot, Switch A) Static Web Packer UI */
(() => {
  'use strict';

  const BANK_LABELS = [
    { idx: 0, pos: '▲ Up',     title: 'Bank 1' },
    { idx: 1, pos: '● Center', title: 'Bank 2' },
    { idx: 2, pos: '▼ Down',   title: 'Bank 3' },
  ];

  const state = {
    catalog: null,
    currentBank: 0,       // 0..2 (Switch A: Up / Center / Down)
    selectedPad: 0,       // 0..9 (P00..P09 within currentBank)
    defaultSlot: 0,       // 0..29 global slot
    slots: Array(TMLPacker.NUM_SLOTS).fill(null),
    // Cache fetched binary assets by instrument id so switching/re-assigning is instant
    assetCache: new Map(),
    promptMenuPcm: null,
    promptDfuPcm: null,
    promptBanksPcm: [null, null, null],
    bootloaderBytes: null,
    activeTab: 'all',
    activeTag: '',
    search: '',
  };

  const q = (sel) => document.querySelector(sel);
  const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const globalSlot = (bank = state.currentBank, pad = state.selectedPad) => bank * TMLPacker.PADS_PER_BANK + pad;
  const slotShortLabel = (gSlot) => `B${Math.floor(gSlot / 10) + 1}·P0${gSlot % 10}`;
  const slotLongLabel  = (gSlot) => `Bank ${Math.floor(gSlot / 10) + 1} · P0${gSlot % 10}`;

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

  function playWavUrl(url) {
    if (!url) return;
    const a = new Audio(url);
    a.play().catch(() => {});
  }

  async function loadCatalogAssets(inst) {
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

  async function assignCatalogInstrument(gSlot, inst, advanceCursor = true) {
    const msg = q('#packStatusMsg');
    if (!inst.firmware_ready) {
      msg.textContent = `${inst.name} has no built binary yet — run \`make update\` or drop its .bin onto ${slotShortLabel(gSlot)}.`;
      return;
    }
    try {
      const { fwBytes, voicePcm, info } = await loadCatalogAssets(inst);
      state.slots[gSlot] = {
        id: inst.id,
        name: inst.name,
        spoken: inst.spoken || inst.name,
        mode: info.kind,
        region: info.region,
        fwBytes,
        fwSize: fwBytes.byteLength,
        voicePcm,
        voiceWavUrl: inst.voice_wav || null,
        repo: inst.repo,
        custom: false,
      };
      if (advanceCursor) {
        // Advance highlight to next empty slot across all 30 slots
        for (let step = 1; step <= TMLPacker.NUM_SLOTS; step++) {
          const cand = (gSlot + step) % TMLPacker.NUM_SLOTS;
          if (!state.slots[cand]) {
            state.currentBank = Math.floor(cand / 10);
            state.selectedPad = cand % 10;
            break;
          }
        }
        msg.textContent = `Assigned ${inst.name} (${info.region}, ${(fwBytes.byteLength / 1024).toFixed(1)} KB) to ${slotLongLabel(gSlot)}.`;
        renderAll();
      }
    } catch (err) {
      msg.textContent = `Failed to load ${inst.name}: ${err.message}`;
    }
  }

  function renderBankTabs() {
    const wrap = q('#bankTabs');
    wrap.replaceChildren(...BANK_LABELS.map(b => {
      const count = state.slots.slice(b.idx * 10, b.idx * 10 + 10).filter(Boolean).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `bank-tab${state.currentBank === b.idx ? ' active' : ''}`;
      btn.innerHTML = `
        <span>${esc(b.pos)} · <strong>${esc(b.title)}</strong> (${count}/10)</span>
        <span class="icon-btn btn-bank-voice" title="Hear spoken ${esc(b.title)} prompt">🔊</span>
      `;
      btn.onclick = (e) => {
        if (e.target.closest('.btn-bank-voice')) {
          e.stopPropagation();
          const pcm = state.promptBanksPcm[b.idx];
          if (pcm) TMLPacker.playPcm24k(pcm);
          return;
        }
        state.currentBank = b.idx;
        renderAll();
      };
      return btn;
    }));
  }

  function renderPadButton(padIdx) {
    const gSlot = globalSlot(state.currentBank, padIdx);
    const s = state.slots[gSlot];
    const isSel = state.selectedPad === padIdx;
    const isDef = state.defaultSlot === gSlot && !!s;
    const btn = document.createElement('div');
    btn.className = `tpad${isSel ? ' selected' : ''}${s ? '' : ' empty'}`;
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    btn.setAttribute('aria-label', `Bank ${state.currentBank + 1} Pad P0${padIdx}`);

    const modeBadge = s
      ? `<span class="mini-badge ${s.mode}">${esc(s.region || s.mode.toUpperCase())}</span>`
      : '';
    const defBadge = isDef ? `<span class="mini-badge def" title="Boots on normal power-up">DEF</span>` : '';

    btn.innerHTML = `
      <div class="tpad-top">
        <span class="pad-id">P0${padIdx}</span>
        <span class="pad-badges">${defBadge}${modeBadge}</span>
      </div>
      <div class="pad-name">${s ? esc(s.name) : 'Empty slot'}</div>
      <div class="pad-meta">
        <span>${s ? `${Math.round(s.fwSize / 1024)} KB` : 'Click to target'}</span>
        ${s ? `<button type="button" class="icon-btn btn-pad-voice" title="Hear spoken pad name">🔊</button>` : ''}
      </div>
    `;

    btn.addEventListener('click', (e) => {
      if (e.target.closest('.btn-pad-voice')) {
        e.stopPropagation();
        auditionSlotVoice(gSlot);
        return;
      }
      state.selectedPad = padIdx;
      renderAll();
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        state.selectedPad = padIdx;
        renderAll();
      }
    });
    return btn;
  }

  function auditionSlotVoice(gSlot) {
    const s = state.slots[gSlot];
    if (!s) return;
    if (s.voicePcm) TMLPacker.playPcm24k(s.voicePcm);
    else if (s.voiceWavUrl) playWavUrl(s.voiceWavUrl);
  }

  function renderPads() {
    renderBankTabs();
    const peaks = q('#padRowPeaks');
    const keys  = q('#padRowKeys');
    peaks.replaceChildren();
    keys.replaceChildren();
    for (let i = 0; i < 3; i++) peaks.append(renderPadButton(i));
    for (let i = 3; i < 10; i++) keys.append(renderPadButton(i));

    const cur = globalSlot();
    q('#lblTargetPad').textContent = slotLongLabel(cur);
    q('#lblCustomSlot').textContent = slotShortLabel(cur);
    q('#lblCustomVoiceSlot').textContent = slotShortLabel(cur);
  }

  function renderInspector() {
    const box = q('#slotInspector');
    const gSlot = globalSlot();
    const s = state.slots[gSlot];
    if (!s) {
      box.innerHTML = `
        <div class="inspector-head">
          <span class="inspector-title">${slotLongLabel(gSlot)} · Empty</span>
          <span class="mini-badge">AVAILABLE</span>
        </div>
        <p class="subhint">Click any instrument card below to assign it to <strong>${slotLongLabel(gSlot)}</strong>, or load a custom <code>.bin</code>.</p>
      `;
      return;
    }
    const isDef = state.defaultSlot === gSlot;
    const voiceKb = s.voicePcm ? (s.voicePcm.byteLength / 1024).toFixed(1) : '0.0';
    box.innerHTML = `
      <div class="inspector-head">
        <span class="inspector-title">${slotLongLabel(gSlot)} · ${esc(s.name)}</span>
        <span class="mini-badge ${s.mode}">${esc(s.region || s.mode.toUpperCase())}</span>
      </div>
      <p class="subhint">
        Firmware: <strong>${(s.fwSize / 1024).toFixed(1)} KB</strong> ·
        Spoken clip: <strong>${voiceKb} KB</strong> (<em>"${esc(s.spoken)}"</em>)
        ${isDef ? ' · <strong style="color:var(--cream)">Default power-on slot</strong>' : ''}
      </p>
      <div class="inspector-actions">
        <button type="button" class="btn-ghost" id="inspAudition">🔊 Hear Name</button>
        <button type="button" class="btn-ghost" id="inspMakeDefault" ${isDef ? 'disabled' : ''}>★ Set Default Boot</button>
        <button type="button" class="btn-ghost" id="inspClear">× Remove</button>
      </div>
    `;
    box.querySelector('#inspAudition').onclick = () => auditionSlotVoice(gSlot);
    box.querySelector('#inspMakeDefault').onclick = () => {
      state.defaultSlot = gSlot;
      renderAll();
    };
    box.querySelector('#inspClear').onclick = () => {
      state.slots[gSlot] = null;
      if (state.defaultSlot === gSlot) {
        const firstOcc = state.slots.findIndex(Boolean);
        state.defaultSlot = firstOcc >= 0 ? firstOcc : 0;
      }
      renderAll();
    };
  }

  function renderMeter() {
    let audioBytes = (state.promptMenuPcm?.byteLength || 0) + (state.promptDfuPcm?.byteLength || 0);
    for (const bp of state.promptBanksPcm) audioBytes += (bp?.byteLength || 0);

    let fwBytes = 0;
    let occupied = 0;
    for (const s of state.slots) {
      if (!s) continue;
      occupied++;
      fwBytes += s.fwSize || 0;
      audioBytes += s.voicePcm?.byteLength || 0;
    }
    const totalBytes = occupied ? (TMLPacker.HEADER_SIZE + audioBytes + fwBytes) : 0;
    const budget = TMLPacker.PACK_BUDGET_BYTES;
    const audPct = Math.min(100, (audioBytes / budget) * 100);
    const fwPct  = Math.min(100 - audPct, (fwBytes / budget) * 100);

    q('#meterAudio').style.width = `${audPct.toFixed(2)}%`;
    q('#meterFw').style.width    = `${fwPct.toFixed(2)}%`;
    q('#lblAudioKb').textContent = Math.round(audioBytes / 1024);
    q('#lblFwKb').textContent    = Math.round(fwBytes / 1024);
    q('#meterSummary').textContent = `${Math.round(totalBytes / 1024)} KB / ${Math.round(budget / 1024)} KB (${occupied}/30 slots)`;
    q('#dialogPackKb').textContent = `${Math.round(totalBytes / 1024)} KB`;

    q('#btnDownloadPack').disabled = occupied === 0;
    q('#btnOpenFlash').disabled = false;
  }

  function renderFilters() {
    if (!state.catalog) return;
    const list = state.catalog.instruments;
    const tabs = [
      { id: 'all', label: 'All', n: list.length },
      { id: 'official', label: 'Official Synthux', n: list.filter(i => i.collection === 'official').length },
      { id: 'community', label: 'Community', n: list.filter(i => i.collection === 'community').length },
      { id: 'ready', label: 'Built Locally', n: list.filter(i => i.firmware_ready).length },
    ];
    const tabWrap = q('#collectionTabs');
    tabWrap.replaceChildren(...tabs.map(t => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tab';
      b.setAttribute('aria-pressed', String(state.activeTab === t.id));
      b.textContent = `${t.label} (${t.n})`;
      b.onclick = () => { state.activeTab = t.id; renderFilters(); renderCatalog(); };
      return b;
    }));

    const tagCounts = new Map();
    for (const inst of list) for (const tg of (inst.tags || [])) tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1);
    const pillWrap = q('#tagPills');
    pillWrap.replaceChildren(...[...tagCounts.keys()].sort().map(tg => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill';
      b.setAttribute('aria-pressed', String(state.activeTag === tg));
      b.textContent = `${tg} (${tagCounts.get(tg)})`;
      b.onclick = () => {
        state.activeTag = state.activeTag === tg ? '' : tg;
        renderFilters();
        renderCatalog();
      };
      return b;
    }));
  }

  function renderCatalog() {
    if (!state.catalog) return;
    const needle = state.search.trim().toLowerCase();
    const filtered = state.catalog.instruments.filter(inst => {
      if (state.activeTab === 'official' && inst.collection !== 'official') return false;
      if (state.activeTab === 'community' && inst.collection !== 'community') return false;
      if (state.activeTab === 'ready' && !inst.firmware_ready) return false;
      if (state.activeTag && !(inst.tags || []).includes(state.activeTag)) return false;
      if (needle) {
        const hay = `${inst.name} ${inst.description} ${inst.author?.name || ''} ${(inst.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    q('#catalogCount').textContent = filtered.length;
    const curTarget = slotShortLabel(globalSlot());
    const grid = q('#instrumentGrid');
    grid.replaceChildren(...filtered.map(inst => {
      const li = document.createElement('li');
      li.className = 'card';
      const assignedSlot = state.slots.findIndex(s => s && s.id === inst.id);
      const modeKind = inst.firmware_kind || inst.expected_mode || 'sram';
      const regionTxt = inst.exec_region || modeKind.toUpperCase();
      const sizeLabel = inst.firmware_size ? `${Math.round(inst.firmware_size / 1024)} KB` : 'pending';
      const shaBadge = inst.commit_sha ? ` · @${inst.commit_sha.slice(0, 7)}` : '';

      li.innerHTML = `
        <div class="card-head">
          <div>
            <h3 class="card-title"><a href="${esc(inst.repo)}" target="_blank" rel="noopener noreferrer">${esc(inst.name)} ↗</a></h3>
            <p class="card-creator">${esc(inst.author?.name || '')}<span style="color:var(--muted);font:400 11px var(--font-mono)">${esc(shaBadge)}</span></p>
          </div>
          <span class="mini-badge ${modeKind}">${esc(regionTxt)} · ${sizeLabel}</span>
        </div>
        <p class="card-desc">${esc(inst.description)}</p>
        <ul class="tags">${(inst.tags || []).map(t => `<li>${esc(t)}</li>`).join('')}</ul>
        <div class="card-actions">
          <button type="button" class="btn-ghost btn-voice" ${inst.voice_wav ? '' : 'disabled'} title="Preview prerecorded spoken name">
            🔊 "${esc(inst.spoken)}"
          </button>
          <button type="button" class="${inst.firmware_ready ? 'btn-outline' : 'btn-ghost'} btn-assign">
            ${assignedSlot >= 0 ? `On ${slotShortLabel(assignedSlot)} · → ${curTarget}` : `+ Assign ${curTarget}`}
          </button>
        </div>
      `;
      li.querySelector('.btn-voice').onclick = () => playWavUrl(inst.voice_wav);
      li.querySelector('.btn-assign').onclick = () => assignCatalogInstrument(globalSlot(), inst, true);
      return li;
    }));
  }

  function renderAll() {
    renderPads();
    renderInspector();
    renderMeter();
    renderCatalog();
  }

  function buildCurrentPackOrAlert() {
    const occupiedIdx = state.slots.findIndex(Boolean);
    if (occupiedIdx === -1) {
      throw new Error('Assign at least one instrument across Banks 1–3 first.');
    }
    const defSlot = state.slots[state.defaultSlot] ? state.defaultSlot : occupiedIdx;
    return TMLPacker.buildPackBinary({
      slots: state.slots,
      defaultSlot: defSlot,
      promptMenuPcm: state.promptMenuPcm,
      promptDfuPcm: state.promptDfuPcm,
      promptBanksPcm: state.promptBanksPcm,
    });
  }

  async function loadAllInstruments() {
    if (!state.catalog) return;
    const ready = state.catalog.instruments.filter(i => i.firmware_ready).slice(0, TMLPacker.NUM_SLOTS);
    state.slots.fill(null);
    q('#packStatusMsg').textContent = `Loading all ${ready.length} instruments across Switch A banks…`;
    await Promise.all(ready.map((inst, idx) => assignCatalogInstrument(idx, inst, false)));
    state.currentBank = 0;
    state.selectedPad = 0;
    state.defaultSlot = 0;
    q('#packStatusMsg').textContent = `Loaded all ${ready.length} instruments (Bank 1: 10/10, Bank 2: ${Math.max(0, ready.length - 10)}/10, Bank 3: open for extras).`;
    renderAll();
  }

  function wireEvents() {
    q('#searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderCatalog();
    });

    q('#btnClearBank').onclick = () => {
      const start = state.currentBank * 10;
      for (let i = start; i < start + 10; i++) state.slots[i] = null;
      state.selectedPad = 0;
      q('#packStatusMsg').textContent = `Cleared Bank ${state.currentBank + 1}.`;
      renderAll();
    };

    q('#btnClearAll').onclick = () => {
      state.slots.fill(null);
      state.currentBank = 0;
      state.selectedPad = 0;
      state.defaultSlot = 0;
      q('#packStatusMsg').textContent = 'Cleared all 30 slots across Banks 1–3.';
      renderAll();
    };

    q('#btnLoadAll').onclick = () => loadAllInstruments();

    q('#btnPreviewMenuVoice').onclick = () => {
      if (state.promptMenuPcm) TMLPacker.playPcm24k(state.promptMenuPcm);
    };
    q('#btnPreviewDfuVoice').onclick = () => {
      if (state.promptDfuPcm) TMLPacker.playPcm24k(state.promptDfuPcm);
    };

    q('#inputCustomBin').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const buf = await f.arrayBuffer();
      const info = TMLPacker.classifyFirmware(buf);
      const msg = q('#packStatusMsg');
      if (info.kind === 'internal') {
        msg.textContent = `Cannot pack ${f.name}: linked for internal flash (0x${info.reset.toString(16)}, BOOT_NONE). Recompile with APP_TYPE=BOOT_SRAM.`;
        return;
      }
      if (info.kind !== 'sram' && info.kind !== 'qspi') {
        msg.textContent = `${f.name} does not look like a valid Cortex-M7 Daisy binary.`;
        return;
      }
      const gSlot = globalSlot();
      const cleanName = f.name.replace(/\.bin$/i, '');
      const slug = cleanName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 23);
      let voicePcm = state.slots[gSlot]?.voicePcm || null;
      const match = state.catalog?.instruments.find(i => cleanName.toLowerCase().includes(i.id.replace(/-/g, '')));
      if (match?.voice_pcm) {
        try { voicePcm = await fetchBuf(match.voice_pcm); } catch (_) {}
      }
      state.slots[gSlot] = {
        id: slug || `slot${gSlot}`,
        name: cleanName.slice(0, 31),
        spoken: match ? match.spoken : cleanName,
        mode: info.kind,
        region: info.region,
        fwBytes: buf,
        fwSize: buf.byteLength,
        voicePcm,
        voiceWavUrl: null,
        custom: true,
      };
      msg.textContent = `Loaded custom ${f.name} (${info.region}, ${(buf.byteLength / 1024).toFixed(1)} KB) onto ${slotLongLabel(gSlot)}.`;
      renderAll();
    };

    q('#inputCustomVoice').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const gSlot = globalSlot();
      const slot = state.slots[gSlot];
      const msg = q('#packStatusMsg');
      if (!slot) {
        msg.textContent = `Assign a firmware to ${slotLongLabel(gSlot)} before attaching a custom voice clip.`;
        return;
      }
      try {
        const pcm = await TMLPacker.decodeAudioTo24kPcm(await f.arrayBuffer());
        slot.voicePcm = pcm;
        slot.spoken = f.name;
        msg.textContent = `Attached custom 24 kHz voice clip (${(pcm.byteLength / 1024).toFixed(1)} KB) to ${slotLongLabel(gSlot)}.`;
        TMLPacker.playPcm24k(pcm);
        renderAll();
      } catch (err) {
        msg.textContent = `Audio decode error: ${err.message}`;
      }
    };

    q('#btnDownloadPack').onclick = () => {
      const msg = q('#packStatusMsg');
      try {
        const res = buildCurrentPackOrAlert();
        const blob = new Blob([res.bytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'multitouch_pack.bin';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        msg.textContent = `Downloaded multitouch_pack.bin (${(res.totalBytes / 1024).toFixed(1)} KB, Pack ID 0x${res.packId.toString(16).toUpperCase()}).`;
      } catch (err) {
        msg.textContent = err.message;
      }
    };

    const dialog = q('#flashDialog');
    q('#btnOpenFlash').onclick = () => dialog.showModal();
    q('#btnCloseDialog').onclick = () => dialog.close();

    q('#btnFlashBootloader').onclick = async () => {
      const st = q('#statusBoot');
      const bar = q('#progBoot');
      st.className = 'status-line';
      st.textContent = 'Preparing multitouch_boot.bin…';
      try {
        if (!state.bootloaderBytes) state.bootloaderBytes = await fetchBuf('multitouch_boot.bin');
        bar.hidden = false;
        bar.value = 0;
        await TMLPacker.flashDfuTarget({
          bytes: state.bootloaderBytes,
          targetAddress: TMLPacker.ADDR_INTERNAL,
          expectQspi: false,
          onStep: (t) => { st.textContent = t; },
          onProgress: (done, total) => { if (total) bar.value = done / total; },
        });
        st.className = 'status-line ok';
        st.textContent = '✓ MultiTouch Bootloader installed! Touch 2 is rebooting into QSPI Update Mode — proceed to Step 2.';
      } catch (err) {
        if (err?.name === 'NotFoundError') st.textContent = '';
        else { st.className = 'status-line err'; st.textContent = err.message || String(err); }
      } finally {
        bar.hidden = true;
      }
    };

    q('#btnFlashPack').onclick = async () => {
      const st = q('#statusPack');
      const bar = q('#progPack');
      st.className = 'status-line';
      try {
        const packed = buildCurrentPackOrAlert();
        st.textContent = `Packed ${(packed.totalBytes / 1024).toFixed(1)} KB — select MultiTouch Bootloader in USB prompt…`;
        bar.hidden = false;
        bar.value = 0;
        await TMLPacker.flashDfuTarget({
          bytes: packed.bytes,
          targetAddress: TMLPacker.ADDR_PACK_QSPI,
          expectQspi: true,
          onStep: (t) => { st.textContent = t; },
          onProgress: (done, total) => { if (total) bar.value = done / total; },
        });
        st.className = 'status-line ok';
        st.textContent = '✓ MultiTouch pack flashed to QSPI (0x900C0000)! Touch 2 is rebooting into your default instrument.';
      } catch (err) {
        if (err?.name === 'NotFoundError') st.textContent = '';
        else { st.className = 'status-line err'; st.textContent = err.message || String(err); }
      } finally {
        bar.hidden = true;
      }
    };
  }

  async function init() {
    loadWordmark();
    wireEvents();
    try {
      const r = await fetch('catalog/catalog.json');
      state.catalog = await r.json();

      const pr = state.catalog.prompts || {};
      const [pm, pd, b1, b2, b3] = await Promise.all([
        pr.menu?.pcm  ? fetchBuf(pr.menu.pcm).catch(() => null)  : null,
        pr.dfu?.pcm   ? fetchBuf(pr.dfu.pcm).catch(() => null)   : null,
        pr.bank1?.pcm ? fetchBuf(pr.bank1.pcm).catch(() => null) : null,
        pr.bank2?.pcm ? fetchBuf(pr.bank2.pcm).catch(() => null) : null,
        pr.bank3?.pcm ? fetchBuf(pr.bank3.pcm).catch(() => null) : null,
      ]);
      state.promptMenuPcm  = pm;
      state.promptDfuPcm   = pd;
      state.promptBanksPcm = [b1, b2, b3];

      renderFilters();
      await loadAllInstruments();
    } catch (err) {
      q('#packStatusMsg').textContent = `Could not load catalog/catalog.json: ${err.message}`;
    }
  }

  init();
})();
