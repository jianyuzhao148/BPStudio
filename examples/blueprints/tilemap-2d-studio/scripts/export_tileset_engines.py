"""Export finished tileset + props + 2-state interactables + common VFX textures into LDtk/Tiled/Godot4/Unity bundles."""
from __future__ import annotations

import argparse
import shutil
from pathlib import Path
from xml.dom import minidom
from xml.etree.ElementTree import Element, SubElement, tostring

from style_contract import CAMERA_ELEVATION_DEG, DUAL_GRID_OFFSET_PX, EXTRUDE_PX, TILE_SIZE, load_json, load_theme, save_json


def pretty_xml(elem: Element) -> str:
    return minidom.parseString(tostring(elem, encoding="utf-8")).toprettyxml(indent="  ", encoding="utf-8").decode("utf-8")


def write_tiled_tsx(t: dict, rel_img: str, out_path: Path) -> None:
    ts = Element("tileset", {
        "version": "1.10", "tiledversion": "1.11.0", "name": t["id"],
        "tilewidth": str(t["tileSize"]), "tileheight": str(t["tileSize"]),
        "spacing": str(t["spacingPx"]), "margin": str(t["marginPx"]),
        "tilecount": str(t["tileCount"]), "columns": str(t["cols"]),
    })
    SubElement(ts, "image", {"source": rel_img, "width": str(t["extrudedWidth"]), "height": str(t["extrudedHeight"])})
    props = SubElement(ts, "properties")
    for k, ty, val in [("role", "string", t["role"]), ("intValue", "int", str(t["intValue"])), ("walkable", "bool", str(bool(t["walkable"])).lower()), ("dualGridOffsetPx", "int", str(t["dualGridOffsetPx"]))]:
        attrs = {"name": k, "value": val}
        if ty != "string": attrs["type"] = ty
        SubElement(props, "property", attrs)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(pretty_xml(ts), encoding="utf-8")


def write_godot_tres(t: dict, tex_res_path: str, out_path: Path) -> None:
    lines = [
        '[gd_resource type="TileSet" load_steps=3 format=3]', "",
        f'[ext_resource type="Texture2D" path="{tex_res_path}" id="1_tex"]', "",
        '[sub_resource type="TileSetAtlasSource" id="TileSetAtlasSource_1"]',
        f'resource_name = "{t["id"]}"', 'texture = ExtResource("1_tex")',
        f'margins = Vector2i({t["marginPx"]}, {t["marginPx"]})',
        f'separation = Vector2i({t["spacingPx"]}, {t["spacingPx"]})',
        f'texture_region_size = Vector2i({t["tileSize"]}, {t["tileSize"]})',
    ]
    for idx in range(t["tileCount"]):
        r, c = divmod(idx, t["cols"])
        lines.append(f"{c}:{r}/0 = 0")
    lines += ["", "[resource]", f'tile_size = Vector2i({t["tileSize"]}, {t["tileSize"]})', 'sources/0 = SubResource("TileSetAtlasSource_1")', ""]
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines), encoding="utf-8")


def build_ldtk_tileset_defs(terrains: list[dict], rel_prefix: str = "../assets/tilesets/") -> list[dict]:
    return [{
        "__cWid": t["cols"], "__cHei": t["rows"], "identifier": f"TS_{t['id']}", "uid": 100 + i,
        "relPath": f"{rel_prefix}{Path(t['extrudedSheetPath']).name}", "embedAtlas": None,
        "pxWid": t["extrudedWidth"], "pxHei": t["extrudedHeight"], "tileGridSize": t["tileSize"],
        "spacing": t["spacingPx"], "padding": t["marginPx"],
        "tags": ["dual_grid" if t["role"] == "overlay" else "base"],
        "tagsSourceEnumUid": None, "enumTags": [], "customData": [], "savedSelections": [], "cachedPixelData": None,
    } for i, t in enumerate(terrains)]


UNITY_DUALGRID_CS = """// Auto-generated reference loader for 64px Dual-Grid (TL=1, TR=2, BL=4, BR=8)
// Import every tileset_*_extruded.png with: PPU=64, FilterMode=Bilinear, MipMaps=Off, SpriteMode=Multiple (64x64, margin=2, spacing=4).
using UnityEngine;
using UnityEngine.Tilemaps;

namespace Tilemap2DStudio
{
    public class DualGridLayerView : MonoBehaviour
    {
        public Tilemap visualTilemap;
        public TileBase[] tiles16 = new TileBase[16];

        public void RebuildFromIntGrid(int width, int height, int[] intGrid, int matchValue)
        {
            if (visualTilemap == null) return;
            visualTilemap.transform.localPosition = new Vector3(-0.5f, 0.5f, 0f);
            visualTilemap.ClearAllTiles();
            for (int dy = 0; dy <= height; dy++)
            for (int dx = 0; dx <= width; dx++)
            {
                int S(int x, int y) => (x >= 0 && x < width && y >= 0 && y < height && intGrid[y * width + x] == matchValue) ? 1 : 0;
                int mask = (S(dx - 1, dy - 1) << 0) | (S(dx, dy - 1) << 1) | (S(dx - 1, dy) << 2) | (S(dx, dy) << 3);
                if (mask > 0 && mask < tiles16.Length && tiles16[mask] != null)
                    visualTilemap.SetTile(new Vector3Int(dx, -dy, 0), tiles16[mask]);
            }
        }
    }
}
"""


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    delivery_dir = Path(cfg["deliveryDir"])
    assets_ts = delivery_dir / "assets" / "tilesets"
    assets_pr = delivery_dir / "assets" / "props"
    assets_in = delivery_dir / "assets" / "interactables"
    assets_fx = delivery_dir / "assets" / "fx"
    for d in (assets_ts, assets_pr, assets_in, assets_fx):
        d.mkdir(parents=True, exist_ok=True)

    dg = load_json(cfg["dualgridReportPath"])
    pr = load_json(cfg["propsReportPath"]) if cfg.get("propsReportPath") and Path(cfg["propsReportPath"]).is_file() else {"props": [], "interactables": []}
    theme = load_theme(dg.get("themeId") or dg.get("presetId") or cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))
    pal = {**theme["palette"], **(cfg.get("palette") or {})}
    atmo = {**theme["atmosphere"], **(cfg.get("atmosphere") or {})}
    level_defaults = {**(theme.get("levelDefaults") or {}), **(cfg.get("levelDefaults") or {})}
    label = str(cfg.get("label") or theme.get("label") or theme["id"])
    targets = [s.strip().lower() for s in (cfg.get("targetEngines") or ["ldtk", "tiled", "godot4", "unity_meta"])]

    exported_terrains = []
    for t in dg.get("terrains") or []:
        ext_dst = assets_ts / Path(t["extrudedSheetPath"]).name
        raw_dst = assets_ts / Path(t["rawSheetPath"]).name
        shutil.copy2(t["extrudedSheetPath"], ext_dst)
        shutil.copy2(t["rawSheetPath"], raw_dst)
        entry = {**t, "exportedExtrudedRel": f"assets/tilesets/{ext_dst.name}", "exportedRawRel": f"assets/tilesets/{raw_dst.name}"}
        mp = t.get("masterPath")
        if mp and Path(mp).is_file():
            m_dst = assets_ts / Path(mp).name
            shutil.copy2(mp, m_dst)
            entry["exportedMasterRel"] = f"assets/tilesets/{m_dst.name}"
        exported_terrains.append(entry)

    exported_props = []
    for p in pr.get("props") or []:
        dst = assets_pr / Path(p["path"]).name
        shutil.copy2(p["path"], dst)
        exported_props.append({**p, "exportedRel": f"assets/props/{dst.name}"})

    exported_inter = []
    for it in pr.get("interactables") or []:
        st_out = {}
        for st, sdata in (it.get("states") or {}).items():
            dst = assets_in / Path(sdata["path"]).name
            shutil.copy2(sdata["path"], dst)
            st_out[st] = {**sdata, "exportedRel": f"assets/interactables/{dst.name}"}
        exported_inter.append({**it, "states": st_out})

    exported_fx = {}
    fx_src_dir = Path(cfg["fxDir"]) if cfg.get("fxDir") else None
    if fx_src_dir and fx_src_dir.is_dir():
        for fp in fx_src_dir.glob("*.png"):
            dst = assets_fx / fp.name
            shutil.copy2(fp, dst)
            exported_fx[fp.stem] = f"assets/fx/{fp.name}"

    artifacts = []
    if "tiled" in targets:
        tdir = delivery_dir / "tiled"
        for t in exported_terrains:
            write_tiled_tsx(t, f"../{t['exportedExtrudedRel']}", tdir / f"{t['id']}.tsx")
        artifacts.append({"engine": "tiled", "dir": tdir.as_posix(), "fileCount": len(exported_terrains)})
    if "ldtk" in targets:
        ldir = delivery_dir / "ldtk"
        save_json(ldir / "tileset-defs.ldtk-fragment.json", {"tilesets": build_ldtk_tileset_defs(exported_terrains)})
        artifacts.append({"engine": "ldtk", "dir": ldir.as_posix(), "fileCount": 1})
    if "godot4" in targets:
        gdir = delivery_dir / "godot4"
        for t in exported_terrains:
            write_godot_tres(t, f"res://{t['exportedExtrudedRel']}", gdir / f"{t['id']}.tres")
        artifacts.append({"engine": "godot4", "dir": gdir.as_posix(), "fileCount": len(exported_terrains)})
    if "unity_meta" in targets:
        udir = delivery_dir / "unity_meta"
        udir.mkdir(parents=True, exist_ok=True)
        save_json(udir / "DualGridImportManifest.json", {
            "pixelsPerUnit": TILE_SIZE, "filterMode": "Bilinear", "mipmapEnabled": False,
            "extrudePx": EXTRUDE_PX, "dualGridOffsetPx": DUAL_GRID_OFFSET_PX,
            "themeId": theme["id"], "presetId": theme["id"], "label": label,
            "palette": pal, "atmosphere": atmo,
            "terrains": exported_terrains, "props": exported_props,
            "interactables": exported_inter, "fx": exported_fx,
        })
        (udir / "DualGridLayerView.cs").write_text(UNITY_DUALGRID_CS, encoding="utf-8")
        artifacts.append({"engine": "unity_meta", "dir": udir.as_posix(), "fileCount": 2})

    save_json(cfg["outManifestPath"], {
        "schemaVersion": "2.0.0",
        "projectId": cfg.get("projectId", "default_project"),
        "biomeId": cfg.get("biomeId", theme["id"]),
        "themeId": theme["id"],
        "presetId": theme["id"],
        "label": label,
        "palette": pal,
        "atmosphere": atmo,
        "levelDefaults": level_defaults,
        "deliveryRoot": delivery_dir.resolve().as_posix(),
        "tileSize": TILE_SIZE, "extrudePx": EXTRUDE_PX, "cameraElevationDeg": CAMERA_ELEVATION_DEG,
        "style": str(cfg.get("style") or theme.get("styleMediumPrompt") or "generic_2d_tilemap"),
        "requestedEngines": targets,
        "terrains": exported_terrains, "props": exported_props,
        "interactables": exported_inter, "fx": exported_fx, "artifacts": artifacts,
    })
    print(f"[export_tileset] theme={theme['id']} terrains={len(exported_terrains)} props={len(exported_props)} interactables={len(exported_inter)} fx={len(exported_fx)}")


if __name__ == "__main__":
    main()
