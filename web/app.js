/* Synthux Touch 2 Multi-Loader — Interactive Static Web Packer UI */
(() => {
  'use strict';

  const state = {
    catalog: null,
    selectedSlot: 0,
    defaultSlot: 0,
    // slots[0..9]: null or { id, name, spoken, mode, fwBytes, fwSize, voicePcm, voiceWavUrl, custom }
    slots: Array(10).fill(null),
    promptMenuPcm: null,
    promptDfuPcm: null,
    bootloaderBytes: null,
    activeTab: 'all',
    activeTag: '',
    search: '',
  };

  const q = (sel) => document.querySelector(sel);
  const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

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

  async function assignCatalogInstrument(slotIdx, inst) {
    const msg = q('#packStatusMsg');
    if (!inst.firmware_ready) {
      msg.textContent = `${inst.name} has no prebuilt binary in local catalog yet — run tools/build_catalog.py --ids ${inst.id} (or drop its .bin onto P0${slotIdx}).`;
      return;
    }
    msg.textContent = `Loading ${inst.name} into P0${slotIdx}…`;
    try {
      const [fwBytes, voicePcm] = await Promise.all([
        fetchBuf(inst.firmware_bin),
        inst.voice_pcm ? fetchBuf(inst.voice_pcm) : Promise.resolve(null),
      ]);
      const info = TMLPacker.classifyFirmware(fwBytes);
      state.slots[slotIdx] = {
        id: inst.id,
        name: inst.name,
        spoken: inst.spoken || inst.name,
        mode: info.kind,
        fwBytes,
        fwSize: fwBytes.byteLength,
        voicePcm,
        voiceWavUrl: inst.voice_wav || null,
        repo: inst.repo,
        custom: false,
      };
      // Advance target highlight to next empty slot if available
      const nextEmpty = state.slots.findIndex((s, idx) => idx > slotIdx && !s);
      if (nextEmpty !== -1) state.selectedSlot = nextEmpty;
      msg.textContent = `Assigned ${inst.name} (${info.kind.toUpperCase()}, ${(fwBytes.byteLength / 1024).toFixed(1)} KB) to P0${slotIdx}.`;
      renderAll();
    } catch (err) {
      msg.textContent = `Failed to load ${inst.name}: ${err.message}`;
    }
  }

  function renderPadButton(slotIdx) {
    const s = state.slots[slotIdx];
    const isSel = state.selectedSlot === slotIdx;
    const isDef = state.defaultSlot === slotIdx && !!s;
    const btn = document.createElement('div');
    btn.className = `tpad${isSel ? ' selected' : ''}${s ? '' : ' empty'}`;
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    btn.setAttribute('aria-label', `Pad P0${slotIdx}`);

    const modeBadge = s
      ? `<span class="mini-badge ${s.mode}">${s.mode.toUpperCase()}</span>`
      : '';
    const defBadge = isDef ? `<span class="mini-badge def" title="Boots on normal power-up">DEF</span>` : '';

    btn.innerHTML = `
      <div class="tpad-top">
        <span class="pad-id">P0${slotIdx}</span>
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
        auditionSlotVoice(slotIdx);
        return;
      }
      state.selectedSlot = slotIdx;
      renderAll();
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        state.selectedSlot = slotIdx;
        renderAll();
      }
    });
    return btn;
  }

  function auditionSlotVoice(slotIdx) {
    const s = state.slots[slotIdx];
    if (!s) return;
    if (s.voicePcm) TMLPacker.playPcm24k(s.voicePcm);
    else if (s.voiceWavUrl) playWavUrl(s.voiceWavUrl);
  }

  function renderPads() {
    const peaks = q('#padRowPeaks');
    const keys  = q('#padRowKeys');
    peaks.replaceChildren();
    keys.replaceChildren();
    for (let i = 0; i < 3; i++) peaks.append(renderPadButton(i));
    for (let i = 3; i < 10; i++) keys.append(renderPadButton(i));
    q('#lblTargetPad').textContent = `P0${state.selectedSlot}`;
    q('#lblCustomSlot').textContent = `P0${state.selectedSlot}`;
    q('#lblCustomVoiceSlot').textContent = `P0${state.selectedSlot}`;
  }

  function renderInspector() {
    const box = q('#slotInspector');
    const idx = state.selectedSlot;
    const s = state.slots[idx];
    if (!s) {
      box.innerHTML = `
        <div class="inspector-head">
          <span class="inspector-title">Pad P0${idx} · Empty</span>
          <span class="mini-badge">AVAILABLE</span>
        </div>
        <p class="subhint">Click any instrument card below to load it into <strong>P0${idx}</strong>, or load a custom <code>BOOT_SRAM</code> / <code>BOOT_QSPI</code> <code>.bin</code>.</p>
      `;
      return;
    }
    const isDef = state.defaultSlot === idx;
    const voiceKb = s.voicePcm ? (s.voicePcm.byteLength / 1024).toFixed(1) : '0.0';
    box.innerHTML = `
      <div class="inspector-head">
        <span class="inspector-title">P0${idx} · ${esc(s.name)}</span>
        <span class="mini-badge ${s.mode}">${s.mode === 'qspi' ? 'BOOT_QSPI (0x90040000)' : 'BOOT_SRAM (0x24000000)'}</span>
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
    box.querySelector('#inspAudition').onclick = () => auditionSlotVoice(idx);
    box.querySelector('#inspMakeDefault').onclick = () => {
      state.defaultSlot = idx;
      renderAll();
    };
    box.querySelector('#inspClear').onclick = () => {
      state.slots[idx] = null;
      if (state.defaultSlot === idx) {
        const firstOcc = state.slots.findIndex(Boolean);
        state.defaultSlot = firstOcc >= 0 ? firstOcc : 0;
      }
      renderAll();
    };
  }

  function renderMeter() {
    let audioBytes = (state.promptMenuPcm?.byteLength || 0) + (state.promptDfuPcm?.byteLength || 0);
    let fwBytes = 0;
    let occupied = 0;
    for (const s of state.slots) {
      if (!s) continue;
      occupied++;
      fwBytes += s.fwSize || 0;
      audioBytes += s.voicePcm?.byteLength || 0;
    }
    const totalBytes = occupied ? (868 + audioBytes + fwBytes) : 0;
    const budget = TMLPacker.PACK_BUDGET_BYTES;
    const audPct = Math.min(100, (audioBytes / budget) * 100);
    const fwPct  = Math.min(100 - audPct, (fwBytes / budget) * 100);

    q('#meterAudio').style.width = `${audPct.toFixed(2)}%`;
    q('#meterFw').style.width    = `${fwPct.toFixed(2)}%`;
    q('#lblAudioKb').textContent = Math.round(audioBytes / 1024);
    q('#lblFwKb').textContent    = Math.round(fwBytes / 1024);
    q('#meterSummary').textContent = `${Math.round(totalBytes / 1024)} KB / ${Math.round(budget / 1024)} KB (${occupied}/10 slots)`;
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
    const grid = q('#instrumentGrid');
    grid.replaceChildren(...filtered.map(inst => {
      const li = document.createElement('li');
      li.className = 'card';
      const assignedPad = state.slots.findIndex(s => s && s.id === inst.id);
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
            ${assignedPad >= 0 ? `On P0${assignedPad} · Put P0${state.selectedSlot}` : `+ Assign P0${state.selectedSlot}`}
          </button>
        </div>
      `;
      li.querySelector('.btn-voice').onclick = () => playWavUrl(inst.voice_wav);
      li.querySelector('.btn-assign').onclick = () => assignCatalogInstrument(state.selectedSlot, inst);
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
      throw new Error('Assign at least one instrument to pads P00–P09 first.');
    }
    const defSlot = state.slots[state.defaultSlot] ? state.defaultSlot : occupiedIdx;
    return TMLPacker.buildPackBinary({
      slots: state.slots,
      defaultSlot: defSlot,
      promptMenuPcm: state.promptMenuPcm,
      promptDfuPcm: state.promptDfuPcm,
    });
  }

  async function autoFillReadySlots() {
    if (!state.catalog) return;
    const byId = new Map(state.catalog.instruments.map(i => [i.id, i]));
    const preferred = (state.catalog.default_ten || [])
      .map(id => byId.get(id))
      .filter(i => i && i.firmware_ready);
    const others = state.catalog.instruments.filter(i => i.firmware_ready && !preferred.includes(i));
    const queue = [...preferred, ...others].slice(0, 10);

    state.slots.fill(null);
    for (let i = 0; i < queue.length; i++) {
      await assignCatalogInstrument(i, queue[i]);
    }
    state.selectedSlot = queue.length < 10 ? queue.length : 0;
    state.defaultSlot = 0;
    renderAll();
  }

  function wireEvents() {
    q('#searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderCatalog();
    });

    q('#btnClearAll').onclick = () => {
      state.slots.fill(null);
      state.selectedSlot = 0;
      state.defaultSlot = 0;
      q('#packStatusMsg').textContent = 'Cleared all 10 slots.';
      renderAll();
    };

    q('#btnLoadPreset').onclick = () => autoFillReadySlots();

    q('#btnPreviewMenuVoice').onclick = () => {
      if (state.promptMenuPcm) TMLPacker.playPcm24k(state.promptMenuPcm);
    };
    q('#btnPreviewDfuVoice').onclick = () => {
      if (state.promptDfuPcm) TMLPacker.playPcm24k(state.promptDfuPcm);
    };

    // Custom .bin file loader for active slot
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
      const cleanName = f.name.replace(/\.bin$/i, '');
      const slug = cleanName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 23);
      // Reuse catalog voice clip if slug matches one of our 19 instruments!
      let voicePcm = state.slots[state.selectedSlot]?.voicePcm || null;
      const match = state.catalog?.instruments.find(i => cleanName.toLowerCase().includes(i.id.replace(/-/g, '')));
      if (match?.voice_pcm) {
        try { voicePcm = await fetchBuf(match.voice_pcm); } catch (_) {}
      }
      state.slots[state.selectedSlot] = {
        id: slug || `slot${state.selectedSlot}`,
        name: cleanName.slice(0, 31),
        spoken: match ? match.spoken : cleanName,
        mode: info.kind,
        fwBytes: buf,
        fwSize: buf.byteLength,
        voicePcm,
        voiceWavUrl: null,
        custom: true,
      };
      msg.textContent = `Loaded custom ${f.name} (${info.kind.toUpperCase()}, ${(buf.byteLength / 1024).toFixed(1)} KB) onto P0${state.selectedSlot}.`;
      renderAll();
    };

    // Custom spoken voice .wav/.mp3 loader for active slot
    q('#inputCustomVoice').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const slot = state.slots[state.selectedSlot];
      const msg = q('#packStatusMsg');
      if (!slot) {
        msg.textContent = `Assign a firmware to P0${state.selectedSlot} before attaching a custom voice clip.`;
        return;
      }
      try {
        const pcm = await TMLPacker.decodeAudioTo24kPcm(await f.arrayBuffer());
        slot.voicePcm = pcm;
        slot.spoken = f.name;
        msg.textContent = `Attached custom 24 kHz voice clip (${(pcm.byteLength / 1024).toFixed(1)} KB) to P0${state.selectedSlot}.`;
        TMLPacker.playPcm24k(pcm);
        renderAll();
      } catch (err) {
        msg.textContent = `Audio decode error: ${err.message}`;
      }
    };

    // Download packed .bin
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

    // WebUSB Flash Modal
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
        st.textContent = '✓ Multi-Bootloader installed! Touch 2 is now rebooting into QSPI Update Mode — proceed to Step 2.';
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
        st.textContent = `Packed ${(packed.totalBytes / 1024).toFixed(1)} KB — select Touch 2 Multi-Bootloader in USB prompt…`;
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
        st.textContent = '✓ 10-slot pack flashed to QSPI (0x900C0000)! Touch 2 is rebooting into your default instrument.';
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

      // Preload spoken system voice prompts ("Select instrument" & "Update mode")
      const pm = state.catalog.prompts?.menu?.pcm;
      const pd = state.catalog.prompts?.dfu?.pcm;
      [state.promptMenuPcm, state.promptDfuPcm] = await Promise.all([
        pm ? fetchBuf(pm).catch(() => null) : null,
        pd ? fetchBuf(pd).catch(() => null) : null,
      ]);

      renderFilters();
      await autoFillReadySlots();
    } catch (err) {
      q('#packStatusMsg').textContent = `Could not load catalog/catalog.json: ${err.message}`;
    }
  }

  init();
})();
