#!/usr/bin/env python3
"""
Auto-syncs `tools/instruments_manifest.json` with upstream `Synthux-Academy/community-instruments`
and the fork `vincentltm/community-instruments` (single source of truth for Official + Community entries).

- Preserves existing `spoken` / `build` overrides in `tools/instruments_manifest.json`.
- Updates descriptions, tags, authors, platform, and repo URLs if changed upstream.
- Automatically detects the Makefile / prebuilt-binary build strategy for newly added Touch II projects.
"""
import argparse
import json
import re
import urllib.request
from pathlib import Path

DEFAULT_REPOS = [
    "Synthux-Academy/community-instruments",
    "vincentltm/community-instruments",
]


def fetch_json(url: str):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Touch2-MultiLoader-Sync/1.0", "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


def humanize_spoken(name: str) -> str:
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

    for candidate in ["Makefile", "firmware/Makefile", "daisy/Makefile", "touch/Makefile"]:
        if candidate in paths:
            sub = "." if candidate == "Makefile" else candidate.rsplit("/", 1)[0]
            return {"kind": "make_sram", "subdir": sub}

    any_mk = [p for p in paths if p.endswith("/Makefile") and not p.startswith(("lib/", "thirdparty/", "host/", "test/"))]
    if any_mk:
        return {"kind": "make_sram", "subdir": any_mk[0].rsplit("/", 1)[0]}

    bins = [p for p in paths if p.endswith(".bin") and "bootloader" not in p.lower()]
    if bins and "github.com/" in repo_url:
        owner_repo = repo_url.split("github.com/", 1)[1]
        chosen = sorted(bins, key=lambda x: ("display" not in x.lower(), x))[0]
        return {
            "kind": "prebuilt_qspi",
            "binary_url": f"https://raw.githubusercontent.com/{owner_repo}/{default_branch}/{chosen}",
        }

    return {"kind": "make_sram", "subdir": "."}


def sync_from_repo(repo_slug: str, by_id: dict, official_order: list, residency_order: list, stats: dict):
    cols_url = f"https://raw.githubusercontent.com/{repo_slug}/main/collections.json"
    proj_api = f"https://api.github.com/repos/{repo_slug}/contents/projects"
    print(f"Checking {repo_slug}...")
    try:
        cols_doc = fetch_json(cols_url)
        for col in cols_doc.get("collections", []):
            cid = col.get("id", "").lower()
            if cid == "official":
                for pid in col.get("projects", []):
                    if pid not in official_order:
                        official_order.append(pid)
            elif "residency" in cid:
                for pid in col.get("projects", []):
                    if pid not in residency_order:
                        residency_order.append(pid)
    except Exception as exc:
        print(f"  WARN: could not fetch collections.json from {repo_slug} ({exc})")

    residency_set = set(residency_order)
    official_set = set(official_order)

    listing = fetch_json(proj_api)
    json_files = [item for item in listing if item.get("name", "").endswith(".json")]

    for item in sorted(json_files, key=lambda x: x["name"]):
        proj = fetch_json(item["download_url"])
        pid = proj["id"]
        platform = proj.get("platform", "touch")
        if pid in official_set:
            target_col = "official"
        elif pid in residency_set:
            target_col = "residency"
        else:
            target_col = "community"

        if pid in by_id:
            cur = by_id[pid]
            changed = False
            if cur.get("platform") != platform:
                cur["platform"] = platform
                changed = True
            if cur.get("collection") != "official" and cur.get("collection") != target_col:
                cur["collection"] = target_col
                changed = True
            for field in ("description", "repo"):
                if proj.get(field) and cur.get(field) != proj.get(field):
                    cur[field] = proj[field]
                    changed = True
            if proj.get("author") and cur.get("author") != proj["author"]:
                cur["author"] = proj["author"]
                changed = True
            # Keep richer existing tags (e.g. "bass", "strings") unless missing upstream/local
            if proj.get("tags") and not cur.get("tags"):
                cur["tags"] = proj["tags"]
                changed = True
            if changed:
                if pid not in stats["updated"]:
                    stats["updated"].append(pid)
            else:
                stats["seen_unchanged"].add(pid)
        else:
            print(f"  + New project discovered ({repo_slug}): {pid} ({proj['name']}, platform={platform})")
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
            stats["added"].append(pid)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default="tools/instruments_manifest.json")
    ap.add_argument("--repos", default=",".join(DEFAULT_REPOS), help="Comma-separated owner/repo sources")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    manifest_path = root / args.manifest
    manifest = json.loads(manifest_path.read_text())

    by_id = {inst["id"]: inst for inst in manifest["instruments"]}
    official_order = [inst["id"] for inst in manifest["instruments"] if inst.get("collection") == "official"]
    residency_order = []
    stats = {"added": [], "updated": [], "seen_unchanged": set()}

    for repo_slug in [r.strip() for r in args.repos.split(",") if r.strip()]:
        try:
            sync_from_repo(repo_slug, by_id, official_order, residency_order, stats)
        except Exception as exc:
            print(f"  WARN: sync failed for {repo_slug}: {exc}")

    community_ids = sorted(k for k, v in by_id.items() if v.get("collection") == "community")
    res_present = [k for k in residency_order if k in by_id and by_id[k].get("collection") == "residency"]
    res_extra = sorted(k for k, v in by_id.items() if v.get("collection") == "residency" and k not in res_present)
    ordered_ids = [k for k in official_order if k in by_id] + res_present + res_extra + community_ids
    if [inst["id"] for inst in manifest["instruments"]] != ordered_ids:
        stats["updated"].append("_order")
    manifest["instruments"] = [by_id[k] for k in ordered_ids]

    unchanged = len(stats["seen_unchanged"] - set(stats["updated"]) - set(stats["added"]))
    print(f"Sync summary: +{len(stats['added'])} added {stats['added'] or ''}, ~{len(stats['updated'])} updated {stats['updated'] or ''}, ={unchanged} unchanged.")
    if not args.dry_run and (stats["added"] or stats["updated"]):
        manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        print(f"Updated {manifest_path}")


if __name__ == "__main__":
    main()
