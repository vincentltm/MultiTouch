#!/usr/bin/env python3
"""
Generates 24,000 Hz 16-bit mono spoken audio clips (.wav for browser preview + .pcm for QSPI pack)
for all 19 Touch 2 instruments and system prompts ("Select instrument", "Update mode").

Uses:
  1. Human recording override if present in tools/voices_override/<slug>.wav
  2. macOS `say` (Samantha / high-clarity voice) + `ffmpeg` silence trim & loudness normalization
  3. Linux CI fallback (`espeak-ng` / `piper`) + `ffmpeg`
"""
import argparse
import json
import os
import shutil
import subprocess
import tempfile
import wave
from pathlib import Path

SAMPLE_RATE = 24000


def render_clip(text: str, out_wav: Path, out_pcm: Path, override_wav: Path | None = None, voice: str = "Samantha"):
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        raw_audio = Path(tmp) / "raw.aiff"
        if override_wav and override_wav.exists():
            src_path = override_wav
        elif shutil.which("say"):
            cmd = ["say", "-v", voice, "-r", "185", "-o", str(raw_audio), text]
            res = subprocess.run(cmd, capture_output=True)
            if res.returncode != 0:
                # Fallback to default system voice if Samantha isn't downloaded
                subprocess.run(["say", "-r", "185", "-o", str(raw_audio), text], check=True)
            src_path = raw_audio
        elif shutil.which("espeak-ng"):
            raw_wav = Path(tmp) / "raw.wav"
            subprocess.run(["espeak-ng", "-s", "155", "-w", str(raw_wav), text], check=True)
            src_path = raw_wav
        else:
            raise RuntimeError("Neither `say` nor `espeak-ng` found for TTS generation.")

        # Convert to 24 kHz 16-bit mono WAV, trim leading/trailing silence, add gentle 12 ms fade-out
        af_chain = (
            "highpass=f=90,"
            "lowpass=f=9500,"
            "silenceremove=start_periods=1:start_threshold=-42dB:"
            "stop_periods=1:stop_duration=0.08:stop_threshold=-45dB,"
            "dynaudnorm=f=75:g=7:p=0.88"
        )
        subprocess.run(
            [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(src_path),
                "-af", af_chain,
                "-ac", "1",
                "-ar", str(SAMPLE_RATE),
                "-sample_fmt", "s16",
                str(out_wav),
            ],
            check=True,
        )

    with wave.open(str(out_wav), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == SAMPLE_RATE
        pcm_bytes = wf.readframes(wf.getnframes())

    out_pcm.write_bytes(pcm_bytes)
    return len(pcm_bytes) // 2


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default="tools/instruments_manifest.json")
    ap.add_argument("--out-dir", default="web/catalog/voices")
    ap.add_argument("--override-dir", default="tools/voices_override")
    ap.add_argument("--voice", default="Samantha")
    ap.add_argument("--missing", action="store_true", help="Only render clips that do not exist yet")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    manifest = json.loads((root / args.manifest).read_text())
    out_dir = root / args.out_dir
    ovr_dir = root / args.override_dir

    total_bytes = 0
    rendered_count = 0
    for key, phrase in manifest.get("prompts", {}).items():
        slug = f"_prompt_{key}"
        wav_p, pcm_p = out_dir / f"{slug}.wav", out_dir / f"{slug}.pcm"
        if args.missing and wav_p.exists() and pcm_p.exists():
            total_bytes += pcm_p.stat().st_size
            continue
        samples = render_clip(phrase, wav_p, pcm_p, ovr_dir / f"{slug}.wav", voice=args.voice)
        rendered_count += 1
        total_bytes += samples * 2
        print(f"  [prompt] {slug:18s} <- {phrase!r:22s} ({samples / SAMPLE_RATE:.2f}s, {samples * 2 / 1024:.1f} KB)")

    for inst in manifest["instruments"]:
        slug = inst["id"]
        phrase = inst.get("spoken") or inst["name"]
        wav_p, pcm_p = out_dir / f"{slug}.wav", out_dir / f"{slug}.pcm"
        if args.missing and wav_p.exists() and pcm_p.exists():
            total_bytes += pcm_p.stat().st_size
            continue
        samples = render_clip(phrase, wav_p, pcm_p, ovr_dir / f"{slug}.wav", voice=args.voice)
        rendered_count += 1
        total_bytes += samples * 2
        print(f"  [voice]  {slug:18s} <- {phrase!r:22s} ({samples / SAMPLE_RATE:.2f}s, {samples * 2 / 1024:.1f} KB)")

    print(f"Voice clips ready ({rendered_count} newly rendered, {total_bytes / 1024:.1f} KB total at 24 kHz 16-bit PCM).")


if __name__ == "__main__":
    main()
