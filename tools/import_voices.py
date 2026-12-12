#!/usr/bin/env python3
"""
Prints an ElevenLabs batch script or slices a single ElevenLabs MP3/WAV export
on silence into `tools/voices_override/<slug>.wav`, then re-renders all 24 kHz
clips (`web/catalog/voices/`) and refreshes `web/catalog/catalog.json`.

Usage:
  python3 tools/import_voices.py --prompt --missing     # Prompt text for instruments missing an override
  python3 tools/import_voices.py --prompt               # Full prompt text for all prompts + instruments
  python3 tools/import_voices.py batch.mp3 --missing    # Slice batch MP3 matching missing overrides
  python3 tools/import_voices.py batch.mp3              # Slice all 26 clips in order
  python3 tools/import_voices.py batch.mp3 --slugs foo,bar
"""
import argparse
import json
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

SAMPLE_RATE = 24000


def all_entries(manifest: dict) -> list[tuple[str, str]]:
    out = []
    for k, phrase in manifest.get("prompts", {}).items():
        out.append((f"_prompt_{k}", phrase))
    for inst in manifest.get("instruments", []):
        out.append((inst["id"], inst.get("spoken") or inst["name"]))
    return out


def detect_segments(samples: tuple[int, ...], expected_count: int):
    hop = SAMPLE_RATE // 100  # 10 ms windows
    peaks = [max(abs(x) for x in samples[i:i + hop]) for i in range(0, len(samples), hop)]

    def cluster(thr: int, min_gap_ms: int):
        min_gap = min_gap_ms // 10
        runs = []
        cur = None
        for idx, p in enumerate(peaks):
            if p > thr and cur is None:
                cur = idx
            elif p <= thr and cur is not None:
                runs.append([cur, idx])
                cur = None
        if cur is not None:
            runs.append([cur, len(peaks)])
        merged = []
        for r in runs:
            if merged and r[0] - merged[-1][1] < min_gap:
                merged[-1][1] = r[1]
            else:
                merged.append(r)
        return merged

    # Prefer settings near 180-220 amp / 160-240 ms pause if multiple match exact count
    candidates = []
    for thr in [180, 220, 140, 260, 320, 400, 100]:
        for gap_ms in [180, 200, 160, 220, 250, 140, 280, 320, 120, 380]:
            segs = cluster(thr, gap_ms)
            if len(segs) == expected_count:
                score = abs(thr - 180) + abs(gap_ms - 180)
                candidates.append((score, thr, gap_ms, segs))

    if not candidates:
        sample_180 = cluster(180, 180)
        raise RuntimeError(
            f"Expected {expected_count} segments separated by silence, but detected {len(sample_180)} "
            f"(at peak>180, gap=180ms). Ensure blank lines separate every phrase in the batch audio."
        )

    candidates.sort(key=lambda c: c[0])
    _, thr, gap_ms, segs = candidates[0]
    return thr, gap_ms, segs, hop


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", nargs="?", help="Input batch .mp3 or .wav from ElevenLabs")
    ap.add_argument("--manifest", default="tools/instruments_manifest.json")
    ap.add_argument("--override-dir", default="tools/voices_override")
    ap.add_argument("--prompt", action="store_true", help="Print copy-paste prompt text instead of importing")
    ap.add_argument("--missing", action="store_true", help="Target only slugs missing a WAV in voices_override/")
    ap.add_argument("--slugs", default="", help="Comma-separated list of exact slugs to import")
    ap.add_argument("--dry-run", action="store_true", help="Inspect detected segments without writing files")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    manifest = json.loads((root / args.manifest).read_text())
    ovr_dir = root / args.override_dir
    entries = all_entries(manifest)
    by_slug = dict(entries)

    if args.slugs:
        selected = []
        for s in [x.strip() for x in args.slugs.split(",") if x.strip()]:
            if s not in by_slug:
                raise SystemExit(f"Unknown slug: {s}")
            selected.append((s, by_slug[s]))
    elif args.missing:
        selected = [(s, p) for (s, p) in entries if not (ovr_dir / f"{s}.wav").exists()]
    else:
        selected = entries

    if args.prompt or not args.audio:
        if not selected:
            print("All voice overrides already exist in tools/voices_override/!")
            return
        print(f"# {len(selected)} voice phrase(s) ({', '.join(s for s, _ in selected)}):\n")
        for _, phrase in selected:
            line = phrase.rstrip(".") + "."
            print(f"{line}\n")
        return

    src = Path(args.audio).expanduser().resolve()
    if not src.exists():
        raise SystemExit(f"Audio file not found: {src}")
    if not selected:
        raise SystemExit("No target slugs selected (use without --missing or pass --slugs).")

    with tempfile.TemporaryDirectory() as tmp:
        tmp_wav = Path(tmp) / "batch_24k.wav"
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(src), "-ac", "1", "-ar", str(SAMPLE_RATE), "-sample_fmt", "s16", str(tmp_wav)],
            check=True,
        )
        with wave.open(str(tmp_wav), "rb") as wf:
            raw = wf.readframes(wf.getnframes())
    samples = struct.unpack(f"<{len(raw) // 2}h", raw)

    thr, gap_ms, merged, hop = detect_segments(samples, len(selected))
    print(f"Detected {len(merged)}/{len(selected)} segments cleanly (thr={thr}, min_gap={gap_ms}ms):")
    for i, ((s, e), (slug, txt)) in enumerate(zip(merged, selected)):
        gap_after = ((merged[i + 1][0] - e) * 10) if i + 1 < len(merged) else 0
        print(f"  {i+1:2d}. {slug:16s} | {txt:20s} | {s/100:5.2f}s - {e/100:5.2f}s | dur={(e-s)/100:4.2f}s | gap_after={gap_after:4d}ms")

    if args.dry_run:
        return

    ovr_dir.mkdir(parents=True, exist_ok=True)
    for idx, ((s, e), (slug, _)) in enumerate(zip(merged, selected)):
        prev_end = merged[idx - 1][1] * hop if idx > 0 else 0
        next_start = merged[idx + 1][0] * hop if idx + 1 < len(merged) else len(samples)
        s_samp = max(prev_end, s * hop - int(SAMPLE_RATE * 0.04))
        e_samp = min(next_start, e * hop + int(SAMPLE_RATE * 0.06))
        if idx > 0:
            s_samp = max((merged[idx - 1][1] + s) * hop // 2, s_samp)
        if idx + 1 < len(merged):
            e_samp = min((e + merged[idx + 1][0]) * hop // 2, e_samp)
        seg = samples[s_samp:e_samp]
        with wave.open(str(ovr_dir / f"{slug}.wav"), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(struct.pack(f"<{len(seg)}h", *seg))

    subprocess.run([sys.executable, str(root / "tools/generate_voice_clips.py")], check=True)
    subprocess.run([sys.executable, str(root / "tools/build_catalog.py"), "--skip-compile"], check=True)


if __name__ == "__main__":
    main()
