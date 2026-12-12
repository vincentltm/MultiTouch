#!/usr/bin/env python3
"""
Auto-syncs `tools/instruments_manifest.json` with the live upstream
`Synthux-Academy/community-instruments` directory on GitHub.

- Preserves the 3 official Synthux Touch 2 instruments and custom `spoken` / `build` overrides.
- Updates descriptions, tags, authors, and repo URLs if changed upstream.
- Automatically detects the Makefile / prebuilt-binary build strategy for any newly added
  `platform: "touch"` community instrument!
"""
import argparse
import json
import re
import urllib.request
from pathlib import Path

UPSTREAM_API = "https://api.github.com/repos/Synthux-Academy/community-instruments/contents/projects"
COLLECTIONS_RAW = "https://raw.githubusercontent.com/Synthux-Academy/community-instruments/main/collections.json"


def fetch_json(url: str):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Touch2-MultiLoader-Sync/1.0", "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


def humanize_spoken(name: str) -> str:
    # Split CamelCase ("TouchBass" -> "Touch Bass") for clearer TTS pronunciation
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", name)
    return re.sub(r"\s+", " ", s).strip()


def auto_detect_build_config(repo_url: str) -> dict:
    """Inspects a newly added GitHub/Codeberg repo to pick its build strategy automatically."""
    repo_url = repo_url.rstrip("/")
    paths = []
    default_branch = "main"
    try:
        if "github.com/" in repo_url:
            owner_repo = repo_url.split("github.com/", 1)[1]
            meta = fetch_json(f"https://api.github.com/repos/{owner_repo}")
            default_branch = meta.get("default_branch", "main")
            tree = fetch_json(f"https://api.github.com/repos/{owner_repo}/git/trees/{default_branch}?recursive=1")
            paths = [t["path"] for t in tree.get("tree", []) if t.get("type") == "blob"]
        elif "codeberg.org/" in repo_url:
            owner_repo = repo_url.split("codeberg.org/", 1)[1]
            meta = fetch_json(f"https://codeberg.org/api/v1/repos/{owner_repo}")
            default_branch = meta.get("default_branch", "main")
            tree = fetch_json(f"https://codeberg.org/api/v1/repos/{owner_repo}/git/trees/{default_branch}?recursive=1")
            paths = [t["path"] for t in tree.get("tree", []) if t.get("type") == "blob"]
    except Exception as exc:
        print(f"  WARN: could not inspect {repo_url} tree ({exc}); defaulting to root make_sram")
        return {"kind": "make_sram", "subdir": "."}

    # Check common Makefile locations
    for candidate in ["Makefile", "firmware/Makefile", "daisy/Makefile", "touch/Makefile"]:
        if candidate in paths:
            sub = "." if candidate == "Makefile" else candidate.rsplit("/", 1)[0]
            return {"kind": "make_sram", "subdir": sub}

    any_mk = [p for p in paths if p.endswith("/Makefile") and not p.startswith(("lib/", "thirdparty/", "host/", "test/"))]
    if any_mk:
        return {"kind": "make_sram", "subdir": any_mk[0].rsplit("/", 1)[0]}

    # Binary-only repo fallback: look for top-level .bin (excluding bootloader)
    bins = [p for p in paths if p.endswith(".bin") and "bootloader" not in p.lower()]
    if bins and "github.com/" in repo_url:
        owner_repo = repo_url.split("github.com/", 1)[1]
        chosen = sorted(bins, key=lambda x: ("display" not in x.lower(), x))[0]
        return {
            "kind": "prebuilt_qspi",
            "binary_url": f"https://raw.githubusercontent.com/{owner_repo}/{default_branch}/{chosen}",
        }

    return {"kind": "make_sram", "subdir": "."}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default="tools/instruments_manifest.json")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    manifest_path = root / args.manifest
    manifest = json.loads(manifest_path.read_text())

    by_id = {inst["id"]: inst for inst in manifest["instruments"]}
    official_order = [inst["id"] for inst in manifest["instruments"] if inst.get("collection") == "official"]

    print(f"Checking upstream collections: {COLLECTIONS_RAW}")
    residency_order = []
    try:
        cols_doc = fetch_json(COLLECTIONS_RAW)
        for col in cols_doc.get("collections", []):
            if "residency" in col.get("id", "").lower():
                residency_order.extend(col.get("projects", []))
    except Exception as exc:
        print(f"  WARN: could not fetch collections.json ({exc})")
    residency_set = set(residency_order)

    print(f"Checking upstream directory: {UPSTREAM_API}")
    listing = fetch_json(UPSTREAM_API)
    json_files = [item for item in listing if item.get("name", "").endswith(".json")]

    added, updated, unchanged = [], [], 0

    for item in sorted(json_files, key=lambda x: x["name"]):
        proj = fetch_json(item["download_url"])
        pid = proj["id"]
        platform = proj.get("platform", "touch")
        target_col = "residency" if pid in residency_set else "community"

        if pid in by_id:
            cur = by_id[pid]
            changed = False
            if cur.get("platform") != platform:
                cur["platform"] = platform
                changed = True
            if cur.get("collection") != "official" and cur.get("collection") != target_col:
                cur["collection"] = target_col
                changed = True
            for field in ("description", "repo", "tags"):
                if proj.get(field) and cur.get(field) != proj.get(field):
                    cur[field] = proj[field]
                    changed = True
            if proj.get("author") and cur.get("author") != proj["author"]:
                cur["author"] = proj["author"]
                changed = True
            if changed:
                updated.append(pid)
            else:
                unchanged += 1
        else:
            print(f"  + New upstream instrument discovered: {pid} ({proj['name']}, platform={platform})")
            build_cfg = auto_detect_build_config(proj["repo"]) if platform == "touch" else {"kind": "external_platform"}
            by_id[pid] = {
                "id": pid,
                "name": proj["name"],
                "spoken": humanize_spoken(proj["name"]),
                "platform": platform,
                "collection": target_col,
                "author": proj["author"],
                "description": proj["description"],
                "repo": proj["repo"],
                "tags": proj.get("tags", []),
                "build": build_cfg,
            }
            added.append(pid)

    # Order: Official (Bank A), Residency in collections.json order (Bank B), Community sorted by id (Bank C)
    community_ids = sorted(k for k, v in by_id.items() if v.get("collection") == "community")
    res_present = [k for k in residency_order if k in by_id and by_id[k].get("collection") == "residency"]
    res_extra = sorted(k for k, v in by_id.items() if v.get("collection") == "residency" and k not in res_present)
    ordered_ids = official_order + res_present + res_extra + community_ids
    if [inst["id"] for inst in manifest["instruments"]] != ordered_ids:
        updated.append("_order")
    manifest["instruments"] = [by_id[k] for k in ordered_ids]

    print(f"Sync summary: +{len(added)} added {added or ''}, ~{len(updated)} updated {updated or ''}, ={unchanged} unchanged.")
    if not args.dry_run and (added or updated):
        manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        print(f"Updated {manifest_path}")


if __name__ == "__main__":
    main()
