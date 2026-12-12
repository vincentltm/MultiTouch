#!/usr/bin/env python3
"""
Generates 24,000 Hz 16-bit mono spoken audio clips (.wav for QSPI staging + .pcm for QSPI pack)
for all Touch 2 instruments and system prompts.

Uses:
  1. Human recording override if present in tools/voices_override/<slug>.wav
  2. Neural TTS via `edge-tts` (en-US-JennyNeural, clear studio articulation)
  3. macOS `say` / Linux `espeak-ng` fallbacks when `edge-tts` is unavailable
"""
import argparse
import json
import os
import shutil
import struct
import subprocess
import tempfile
import wave
from pathlib import Path

SAMPLE_RATE = 24000
DEFAULT_EDGE_VOICE = "en-US-AvaMultilingualNeural"
DEFAULT_EDGE_RATE = "-10%"


def _find_edge_tts() -> str | None:
    """Return path to edge-tts CLI if available in PATH, env, or /tmp/tts_venv."""
    candidates = [
        os.environ.get("EDGE_TTS_BIN"),
        shutil.which("edge-tts"),
        "/tmp/tts_venv/bin/edge-tts",
    ]
    for c in candidates:
        if c and Path(c).is_file() and os.access(c, os.X_OK):
            return c
    return None


def _trim_fade_normalize(raw_wav: Path, out_wav: Path) -> bytes:
    """Trim outer silence with consonant pre-roll, peak-normalize, and apply clean edge fades."""
    with wave.open(str(raw_wav), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == SAMPLE_RATE
        raw_bytes = wf.readframes(wf.getnframes())

    samples = list(struct.unpack(f"<{len(raw_bytes) // 2}h", raw_bytes))
    if not samples:
        samples = [0]

    # Back up 15 ms before first onset above -47 dB so initial consonants stay intact.
    start_idx = next((i for i, s in enumerate(samples) if abs(s) > 140), 0)
    end_idx = next((i for i in range(len(samples) - 1, -1, -1) if abs(samples[i]) > 120), len(samples) - 1)
    start_idx = max(0, start_idx - int(SAMPLE_RATE * 0.015))
    end_idx = min(len(samples), end_idx + 1 + int(SAMPLE_RATE * 0.020))
    trimmed = samples[start_idx:end_idx] or [0]

    peak = max(abs(s) for s in trimmed)
    # Target -8.9 dBFS (0.36 * full scale) so spoken menu prompts match normal synth headphone levels
    scale = (0.36 * 32767.0 / peak) if peak > 0 else 1.0
    fade_in = min(len(trimmed), int(SAMPLE_RATE * 0.008))
    fade_out = min(len(trimmed), int(SAMPLE_RATE * 0.015))

    out_samples = []
    n = len(trimmed)
    for i, s in enumerate(trimmed):
        env = 1.0
        if i < fade_in and fade_in > 0:
            env = min(env, i / float(fade_in))
        rem = n - 1 - i
        if rem < fade_out and fade_out > 0:
            env = min(env, rem / float(fade_out))
        val = int(round(s * scale * env))
        out_samples.append(max(-32767, min(32767, val)))

    pcm_bytes = struct.pack(f"<{len(out_samples)}h", *out_samples)
    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm_bytes)
    return pcm_bytes


def render_clip(
    text: str,
    out_wav: Path,
    out_pcm: Path,
    override_wav: Path | None = None,
    voice: str = "Samantha",
    edge_voice: str = DEFAULT_EDGE_VOICE,
    edge_rate: str = DEFAULT_EDGE_RATE,
):
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        edge_bin = _find_edge_tts()
        if override_wav and override_wav.exists():
            src_path = override_wav
        elif edge_bin:
            raw_mp3 = tmp_dir / "raw.mp3"
            subprocess.run(
                [edge_bin, "--voice", edge_voice, f"--rate={edge_rate}", "--text", text, "--write-media", str(raw_mp3)],
                check=True,
                capture_output=True,
            )
            src_path = raw_mp3
        elif shutil.which("say"):
            raw_audio = tmp_dir / "raw.aiff"
            cmd = ["say", "-v", voice, "-r", "145", "-o", str(raw_audio), text]
            res = subprocess.run(cmd, capture_output=True)
            if res.returncode != 0:
                subprocess.run(["say", "-r", "145", "-o", str(raw_audio), text], check=True)
            src_path = raw_audio
        elif shutil.which("espeak-ng"):
            raw_wav = tmp_dir / "raw.wav"
            subprocess.run(["espeak-ng", "-s", "135", "-w", str(raw_wav), text], check=True)
            src_path = raw_wav
        else:
            raise RuntimeError("Neither `edge-tts`, `say`, nor `espeak-ng` found for TTS generation.")

        raw24_wav = tmp_dir / "raw24.wav"
        subprocess.run(
            [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(src_path),
                "-af", "highpass=f=80,lowpass=f=10000",
                "-ac", "1",
                "-ar", str(SAMPLE_RATE),
                "-sample_fmt", "s16",
                str(raw24_wav),
            ],
            check=True,
        )
        pcm_bytes = _trim_fade_normalize(raw24_wav, out_wav)

    out_pcm.write_bytes(pcm_bytes)
    return len(pcm_bytes) // 2


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default="tools/instruments_manifest.json")
    ap.add_argument("--out-dir", default="web/catalog/voices")
    ap.add_argument("--override-dir", default="tools/voices_override")
    ap.add_argument("--voice", default="Samantha")
    ap.add_argument("--edge-voice", default=DEFAULT_EDGE_VOICE)
    ap.add_argument("--edge-rate", default=DEFAULT_EDGE_RATE)
    ap.add_argument("--missing", action="store_true", help="Only render clips that do not exist yet")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    manifest = json.loads((root / args.manifest).read_text())
    out_dir = root / args.out_dir
    ovr_dir = root / args.override_dir
    backend = f"edge-tts ({args.edge_voice})" if _find_edge_tts() else f"fallback ({args.voice})"
    print(f"Rendering voice clips using {backend}...")

    total_bytes = 0
    rendered_count = 0
    for key, phrase in manifest.get("prompts", {}).items():
        slug = f"_prompt_{key}"
        wav_p, pcm_p = out_dir / f"{slug}.wav", out_dir / f"{slug}.pcm"
        if args.missing and wav_p.exists() and pcm_p.exists():
            total_bytes += pcm_p.stat().st_size
            continue
        samples = render_clip(
            phrase, wav_p, pcm_p, ovr_dir / f"{slug}.wav",
            voice=args.voice, edge_voice=args.edge_voice, edge_rate=args.edge_rate,
        )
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
        samples = render_clip(
            phrase, wav_p, pcm_p, ovr_dir / f"{slug}.wav",
            voice=args.voice, edge_voice=args.edge_voice, edge_rate=args.edge_rate,
        )
        rendered_count += 1
        total_bytes += samples * 2
        print(f"  [voice]  {slug:18s} <- {phrase!r:22s} ({samples / SAMPLE_RATE:.2f}s, {samples * 2 / 1024:.1f} KB)")

    print(f"Voice clips ready ({rendered_count} newly rendered, {total_bytes / 1024:.1f} KB total at 24 kHz 16-bit PCM).")


if __name__ == "__main__":
    main()
