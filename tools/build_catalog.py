#!/usr/bin/env python3
"""
Builds/fetches firmware binaries for the Touch 2 Multi-Loader catalog
and emits `web/catalog/catalog.json` + `web/catalog/build_state.json`.

Modes:
  --update         (Recommended) Checks each repo's live upstream git HEAD commit SHA via
                   `git ls-remote`: builds any missing or upstream-updated instruments, and
                   skips already up-to-date binaries in < 0.3s each!
  --all            Force rebuild/refetch of all instruments regardless of commit SHA
  --ids a,b,c      Force build/fetch only specific instrument IDs
  --skip-compile   Only scan existing .bin files and regenerate catalog.json
"""
import argparse
import datetime
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import urllib.request
import zlib
from pathlib import Path


def classify_vector_table(bin_bytes: bytes) -> tuple[str, int, int]:
    if len(bin_bytes) < 8:
        return ("unknown", 0, 0)
    sp, reset = struct.unpack("<II", bin_bytes[:8])
    stack_ok = (
        (0x20000000 <= sp <= 0x20020000)
        or (0x24000000 <= sp <= 0x24080000)
        or (0x30000000 <= sp <= 0x30048000)
        or (0x38000000 <= sp <= 0x38010000)
    )
    if not stack_ok or (reset & 1) == 0:
        return ("unknown", sp, reset)
    if 0x24000000 <= reset < 0x24080000 or 0x30008000 <= reset < 0x30048000:
        return ("sram", sp, reset)
    if 0x90040000 <= reset < 0x90800000:
        return ("qspi", sp, reset)
    if 0x08000000 <= reset < 0x08020000:
        return ("internal", sp, reset)
    return ("unknown", sp, reset)


def download_bytes(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "Touch2-MultiLoader-Builder/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def get_upstream_head_sha(inst: dict, root: Path) -> str:
    b = inst.get("build", {})
    if b.get("local_dir") and (root / b["local_dir"]).exists():
        res = subprocess.run(
            ["git", "-C", str((root / b["local_dir"]).resolve()), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
        )
        if res.returncode == 0:
            return res.stdout.strip()
    try:
        res = subprocess.run(
            ["git", "ls-remote", inst["repo"], "HEAD"],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.split()[0].strip()
    except Exception:
        pass
    return ""


def ensure_repo_cloned(repo_url: str, repo_dir: Path, use_shared_libs: bool, target_sha: str = ""):
    if repo_dir.exists():
        cur = subprocess.run(["git", "-C", str(repo_dir), "rev-parse", "HEAD"], capture_output=True, text=True)
        if target_sha and cur.returncode == 0 and cur.stdout.strip() != target_sha:
            shutil.rmtree(repo_dir)
    if not repo_dir.exists():
        clone_cmd = ["git", "clone", "--depth", "1", "--filter=blob:none"]
        if not use_shared_libs:
            clone_cmd.extend(["--recursive", "--shallow-submodules", "--jobs", "8"])
        clone_cmd.extend([repo_url, str(repo_dir)])
        subprocess.run(clone_cmd, check=True)


def make_env_with_python_shim(work_dir: Path) -> dict:
    """Ensures `python` resolves to `python3` for Makefiles like TouchPlaited."""
    env = os.environ.copy()
    if not shutil.which("python"):
        shim_dir = work_dir / "_bin_shims"
        shim_dir.mkdir(parents=True, exist_ok=True)
        shim_py = shim_dir / "python"
        if not shim_py.exists():
            shim_py.symlink_to(sys.executable)
        env["PATH"] = f"{shim_dir}:{env.get('PATH', '')}"
    return env


def fetch_author_solo_release(inst: dict) -> tuple[str, str, str, bytes] | None:
    """Fetches the author's official prebuilt .bin release (GitHub Releases API or explicit solo_url)."""
    b = inst.get("build", {})
    url = b.get("solo_url") or b.get("binary_url")
    tag = b.get("solo_tag", "release")
    if not url and "github.com/" in inst["repo"]:
        owner_repo = inst["repo"].split("github.com/")[1].strip("/")
        req = urllib.request.Request(
            f"https://api.github.com/repos/{owner_repo}/releases",
            headers={"User-Agent": "Touch2-MultiLoader-Builder/1.0"},
        )
        with urllib.request.urlopen(req, timeout=15) as r:
            rels = json.loads(r.read())
        for rel in rels:
            bins = [a for a in rel.get("assets", []) if a.get("name", "").lower().endswith(".bin")]
            if bins:
                url = bins[0]["browser_download_url"]
                tag = rel.get("tag_name") or bins[0]["name"]
                break
    if not url:
        return None
    data = download_bytes(url)
    kind, _sp, _rv = classify_vector_table(data)
    if kind not in ("internal", "sram", "qspi"):
        raise RuntimeError(f"Unexpected author binary vector table ({kind}) from {url}")
    return (tag, url.split("/")[-1], url, data)


def compile_repo(
    inst: dict,
    by_id: dict,
    work_dir: Path,
    tools_dir: Path,
    shared_libdaisy: Path | None,
    shared_daisysp: Path | None,
    gcc_path: str | None,
    target_sha: str = "",
) -> bytes:
    b = inst["build"]
    slug = inst["id"]
    use_shared = (not b.get("use_local_libs")) and bool(shared_libdaisy and (shared_libdaisy / "build/libdaisy.a").exists())

    # Ensure any dependent repository is cloned (e.g. glor-na-si includes TouchString/lib headers)
    for dep_id in b.get("depends_on", []):
        dep = by_id.get(dep_id)
        if dep:
            ensure_repo_cloned(dep["repo"], work_dir / dep_id, use_shared)

    if b.get("local_dir") and (tools_dir.parent / b["local_dir"]).exists():
        repo_dir = (tools_dir.parent / b["local_dir"]).resolve()
        use_temp_build = True
    else:
        repo_dir = work_dir / slug
        use_temp_build = False
        ensure_repo_cloned(inst["repo"], repo_dir, use_shared, target_sha=target_sha)
        if not use_shared and not (repo_dir / b.get("subdir", ".") / "lib/libDaisy/core/Makefile").exists():
            subprocess.run(
                ["git", "-C", str(repo_dir), "submodule", "update", "--init", "--recursive", "--depth", "1", "--jobs", "8"],
                check=True,
            )

    # Initialize specific lightweight submodules if needed (e.g. TouchPlaited's thirdparty/stmlib)
    for sub in b.get("submodules", []):
        subprocess.run(["git", "-C", str(repo_dir), "submodule", "update", "--init", "--depth", "1", sub], check=True)

    make_dir = repo_dir / b.get("subdir", ".")
    build_out = (work_dir / f"build_{slug}") if use_temp_build else (make_dir / "build")
    if build_out.exists():
        shutil.rmtree(build_out)
    build_out.mkdir(parents=True, exist_ok=True)

    make_args = ["make", "-C", str(make_dir), "-j8"]
    if use_temp_build:
        make_args.append(f"BUILD_DIR={build_out}")
    if gcc_path:
        make_args.append(f"GCC_PATH={gcc_path}")

    for k, v in b.get("make_vars", {}).items():
        expanded = str(v).replace("{work_dir}", str(work_dir))
        make_args.append(f"{k}={expanded}")

    local_libdaisy = make_dir / "lib/libDaisy"
    if not (local_libdaisy / "build/libdaisy.a").exists():
        if use_shared:
            make_args.append(f"LIBDAISY_DIR={shared_libdaisy}")
            if shared_daisysp and (shared_daisysp / "build/libdaisysp.a").exists():
                make_args.append(f"DAISYSP_DIR={shared_daisysp}")
        elif local_libdaisy.exists():
            subprocess.run(["make", "-C", str(local_libdaisy), "-j8"] + ([f"GCC_PATH={gcc_path}"] if gcc_path else []), check=True)
            local_daisysp = make_dir / "lib/DaisySP"
            if local_daisysp.exists():
                subprocess.run(["make", "-C", str(local_daisysp), "-j8"] + ([f"GCC_PATH={gcc_path}"] if gcc_path else []), check=True)
                if (local_daisysp / "DaisySP-LGPL/Makefile").exists():
                    subprocess.run(["make", "-C", str(local_daisysp / "DaisySP-LGPL"), "-j8"] + ([f"GCC_PATH={gcc_path}"] if gcc_path else []), check=True)

    env = make_env_with_python_shim(work_dir)
    kind = b["kind"]
    if kind == "make_sram":
        res = subprocess.run(make_args + ["APP_TYPE=BOOT_SRAM"], env=env)
        if res.returncode != 0:
            # Stock STM32H750IB_sram.lds places .bss in 128 KB DTCMRAM; retry with
            # tml_boot_ramd2.lds (256 KB code in RAM_D2 + full 512 KB .bss in SRAM)
            print(f"  [retry]   {slug} overflowed DTCMRAM; linking with tml_boot_ramd2.lds...")
            shutil.rmtree(build_out, ignore_errors=True)
            build_out.mkdir(parents=True, exist_ok=True)
            ramd2_lds = (tools_dir / "tml_boot_ramd2.lds").resolve()
            subprocess.run(make_args + ["APP_TYPE=BOOT_SRAM", f"LDSCRIPT={ramd2_lds}"], env=env, check=True)
    elif kind == "make_sram_itcm":
        lds = (tools_dir / b["ldscript"]).resolve()
        subprocess.run(make_args + ["APP_TYPE=BOOT_SRAM", f"LDSCRIPT={lds}"], env=env, check=True)
    elif kind == "make_qspi":
        subprocess.run(make_args + ["APP_TYPE=BOOT_QSPI"], env=env, check=True)
    else:
        raise ValueError(f"Unsupported compile kind: {kind}")

    bins = sorted(build_out.glob("*.bin"), key=lambda p: p.stat().st_size, reverse=True)
    if not bins:
        raise RuntimeError(f"No .bin output found in {build_out} for {slug}")
    return bins[0].read_bytes()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default="tools/instruments_manifest.json")
    ap.add_argument("--catalog-dir", default="web/catalog")
    ap.add_argument("--work-dir", default="/tmp/tml2_catalog_work")
    ap.add_argument("--update", action="store_true", help="Incremental update: build missing or upstream-changed repos")
    ap.add_argument("--all", action="store_true", help="Force rebuild/fetch all instruments")
    ap.add_argument("--ids", default="", help="Comma-separated list of instrument IDs to force build/fetch")
    ap.add_argument("--skip-compile", action="store_true", help="Only scan existing .bin files")
    ap.add_argument("--fetch-solo", action="store_true", help="Fetch author-released solo .bin binaries")
    default_gcc = "" if shutil.which("arm-none-eabi-gcc") else str(Path.home() / ".pico-sdk/toolchain/14_2_Rel1/bin")
    ap.add_argument("--gcc-path", default=os.environ.get("GCC_PATH", default_gcc))
    ap.add_argument("--shared-libdaisy", default=os.environ.get("SHARED_LIBDAISY_DIR", ""))
    ap.add_argument("--shared-daisysp", default=os.environ.get("SHARED_DAISYSP_DIR", ""))
    ap.add_argument("--failures-json", default="", help="Optional path to write failed builds JSON")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    tools_dir = root / "tools"
    manifest = json.loads((root / args.manifest).read_text())
    by_id = {inst["id"]: inst for inst in manifest["instruments"]}

    cat_dir = root / args.catalog_dir
    fw_dir = cat_dir / "firmware"
    voices_dir = cat_dir / "voices"
    state_path = cat_dir / "build_state.json"
    fw_dir.mkdir(parents=True, exist_ok=True)
    work_dir = Path(args.work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)

    build_state = json.loads(state_path.read_text()) if state_path.exists() else {}

    gcc_path = args.gcc_path if (args.gcc_path and Path(args.gcc_path).exists()) else None
    shared_libdaisy = (
        Path(args.shared_libdaisy).resolve()
        if args.shared_libdaisy
        else (root / "../TouchBends/lib/libDaisy").resolve()
    )
    shared_daisysp = (
        Path(args.shared_daisysp).resolve()
        if args.shared_daisysp
        else (root / "../TouchBends/lib/DaisySP").resolve()
    )

    target_ids = {s.strip() for s in args.ids.split(",") if s.strip()} if args.ids else set()
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    failures = []
    catalog_entries = []
    for inst in manifest["instruments"]:
        slug = inst["id"]
        b = inst["build"]
        bin_path = fw_dir / f"{slug}.bin"
        prev_state = build_state.get(slug, {})

        remote_sha = ""
        if args.update or args.all or (slug in target_ids) or not prev_state.get("commit_sha"):
            remote_sha = get_upstream_head_sha(inst, root)

        needs_build = False
        if args.all or (slug in target_ids):
            needs_build = True
        elif args.update:
            if b["kind"] == "external_platform":
                needs_build = False
            elif not bin_path.exists():
                needs_build = True
            elif remote_sha and prev_state.get("commit_sha") and prev_state.get("commit_sha") != remote_sha:
                print(f"[updated] {slug} upstream changed ({prev_state['commit_sha'][:7]} -> {remote_sha[:7]})")
                needs_build = True
            else:
                # Record baseline SHA for already-built binaries so future updates skip them!
                if remote_sha and not prev_state.get("commit_sha"):
                    build_state[slug] = {"commit_sha": remote_sha, "built_at": now_iso}

        if needs_build and not args.skip_compile and b["kind"] != "external_platform":
            try:
                if b["kind"] == "prebuilt_qspi":
                    print(f"[fetch]   {slug} <- {b['binary_url']}")
                    data = download_bytes(b["binary_url"])
                else:
                    print(f"[compile] {slug} ({b['kind']})...")
                    data = compile_repo(
                        inst, by_id, work_dir, tools_dir, shared_libdaisy, shared_daisysp, gcc_path, target_sha=remote_sha
                    )
                bin_path.write_bytes(data)
                build_state[slug] = {"commit_sha": remote_sha, "built_at": now_iso}
            except Exception as exc:
                print(f"  WARN: could not build {slug}: {exc}")
                failures.append({"id": slug, "name": inst["name"], "repo": inst["repo"], "build": b, "error": str(exc)})

        solo_path = fw_dir / f"{slug}_solo.bin"
        if args.fetch_solo:
            try:
                solo_res = fetch_author_solo_release(inst)
                if solo_res:
                    tag, fname, solo_url, solo_data = solo_res
                    solo_path.write_bytes(solo_data)
                    st = build_state.setdefault(slug, {"commit_sha": remote_sha, "built_at": now_iso})
                    st["solo_version"] = tag
                    st["solo_filename"] = fname
                    st["solo_url"] = solo_url
                    print(f"  [solo]  {slug:15s} <- {fname} ({tag}, {len(solo_data)/1024:.1f} KB)")
            except Exception as exc:
                print(f"  WARN: could not fetch author solo release for {slug}: {exc}")

        cur_sha = build_state.get(slug, {}).get("commit_sha") or remote_sha
        built_at = build_state.get(slug, {}).get("built_at", "")

        entry = {
            "id": slug,
            "name": inst["name"],
            "spoken": inst.get("spoken") or inst["name"],
            "platform": inst.get("platform", "touch"),
            "collection": inst["collection"],
            "author": inst["author"],
            "description": inst["description"],
            "repo": inst["repo"],
            "tags": inst["tags"],
            "commit_sha": cur_sha,
            "built_at": built_at,
            "expected_mode": "qspi" if "qspi" in b["kind"] else "sram",
            "voice_wav": f"catalog/voices/{slug}.wav" if (voices_dir / f"{slug}.wav").exists() else None,
            "voice_pcm": f"catalog/voices/{slug}.pcm" if (voices_dir / f"{slug}.pcm").exists() else None,
            "voice_bytes": (voices_dir / f"{slug}.pcm").stat().st_size if (voices_dir / f"{slug}.pcm").exists() else 0,
            "firmware_ready": False,
        }

        if bin_path.exists():
            raw = bin_path.read_bytes()
            kind, sp, reset = classify_vector_table(raw)
            crc = zlib.crc32(raw) & 0xFFFFFFFF
            sha = hashlib.sha256(raw).hexdigest()
            region_label = "RAM_D2" if (0x30008000 <= reset < 0x30048000) else kind.upper()
            entry.update({
                "firmware_ready": kind in ("sram", "qspi"),
                "firmware_bin": f"catalog/firmware/{slug}.bin",
                "firmware_size": len(raw),
                "firmware_kind": kind,
                "exec_region": region_label,
                "reset_handler": f"0x{reset:08X}",
                "crc32": f"0x{crc:08X}",
                "sha256": sha,
            })
            if solo_path.exists():
                solo_raw = solo_path.read_bytes()
                skind, _ssp, _srv = classify_vector_table(solo_raw)
                st_meta = build_state.get(slug, {})
                entry["solo_bin"] = f"catalog/firmware/{slug}_solo.bin"
                entry["solo_kind"] = skind
                entry["solo_size"] = len(solo_raw)
                entry["solo_address"] = "0x08000000" if skind == "internal" else "0x90040000"
                entry["solo_version"] = st_meta.get("solo_version", "")
                entry["solo_filename"] = st_meta.get("solo_filename", "")
                entry["solo_url"] = st_meta.get("solo_url", "")
            short_sha = cur_sha[:7] if cur_sha else "local"
            print(f"  [ready] {slug:15s} | {region_label:6s} | {len(raw)/1024:6.1f} KB | entry=0x{reset:08X} | @{short_sha}")

        catalog_entries.append(entry)

    state_path.write_text(json.dumps(build_state, indent=2) + "\n")

    prompts_meta = {}
    for key in manifest.get("prompts", {}):
        pcm_p = voices_dir / f"_prompt_{key}.pcm"
        wav_p = voices_dir / f"_prompt_{key}.wav"
        prompts_meta[key] = {
            "text": manifest["prompts"][key],
            "pcm": f"catalog/voices/_prompt_{key}.pcm" if pcm_p.exists() else None,
            "wav": f"catalog/voices/_prompt_{key}.wav" if wav_p.exists() else None,
            "bytes": pcm_p.stat().st_size if pcm_p.exists() else 0,
        }

    boot_bin = root / "web/multitouch_boot.bin"
    out_json = {
        "schema_version": 1,
        "generated_at": now_iso,
        "pack_base_address": "0x900C0000",
        "bootloader": {
            "bin": "multitouch_boot.bin",
            "version": "2.2",
            "address": "0x08000000",
            "size": boot_bin.stat().st_size if boot_bin.exists() else 0,
        },
        "default_ten": manifest["default_ten"],
        "prompts": prompts_meta,
        "instruments": catalog_entries,
    }
    (cat_dir / "catalog.json").write_text(json.dumps(out_json, indent=2) + "\n")
    if args.failures_json:
        Path(args.failures_json).write_text(json.dumps(failures, indent=2) + "\n")
    ready_count = sum(1 for e in catalog_entries if e["firmware_ready"])
    print(f"\nWrote {cat_dir / 'catalog.json'} ({ready_count}/{len(catalog_entries)} binaries ready).")


if __name__ == "__main__":
    main()
