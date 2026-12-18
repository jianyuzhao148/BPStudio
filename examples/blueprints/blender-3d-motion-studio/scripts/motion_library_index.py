"""Fast deterministic motion library indexer and bilingual (ZH/EN) retriever.

Scans user drop-in motion libraries (`inputs/motion-library`), sibling built-in Mixamo
collections (`../four-view-3d-mixamo/mixamo-animations*`), cached video-to-BVH extractions
(`inputs/video-mocap-cache`), and optional prior delivered animation packs.

Reads lightweight headers directly (pure Python stdlib, no Blender required):
  - `.bvh`: HIERARCHY joints, Frames, Frame Time (fps / duration), skeleton family, fingers
  - `.glb`: 12-byte header + JSON chunk -> per-animation clip names, durations, joint count
  - `.fbx`: binary/ASCII validity + filename/folder/sidecar metadata

Maintains an incremental mtime+size cache and scores queries using BM25-like weighting with
a curated Chinese<->English game-animation synonym dictionary plus category, weapon, loop,
pose-mode, and real-mocap source-type bonuses.

Usage:
    python scripts/motion_library_index.py --config <index-config.json>
    python scripts/motion_library_index.py --library-dir inputs/motion-library --query "剑 蓄力 下劈"
"""

import argparse
import json
import math
import os
import re
import struct
import sys
from collections import Counter


SUPPORTED_EXTS = (".fbx", ".glb", ".bvh")
SKIP_DIR_NAMES = {".git", ".bps", ".godot", "__pycache__", "node_modules", "round_1", "round_2", "round_3", "fix_r1", "fix_r2"}

# Curated bilingual ZH <-> EN expansion for game-animation retrieval.
ZH_SYNONYMS = {
    "待机": ["idle", "stand", "standing", "guard", "breathe", "stance"],
    "站立": ["stand", "standing", "idle"],
    "警备": ["guard", "idle", "combat", "ready"],
    "呼吸": ["idle", "breathe", "standing"],
    "走": ["walk", "walking", "locomotion", "stride"],
    "行走": ["walk", "walking", "locomotion"],
    "步行": ["walk", "walking", "locomotion"],
    "跑": ["run", "running", "sprint", "jog", "locomotion"],
    "奔跑": ["run", "running", "sprint", "locomotion"],
    "冲刺": ["sprint", "run", "dash", "charge"],
    "疾步": ["run", "sprint", "jog"],
    "原地": ["inplace", "in_place", "stationary"],
    "跳": ["jump", "jumping", "leap", "hop", "aerial"],
    "跳跃": ["jump", "jumping", "leap", "aerial"],
    "起跳": ["jump", "takeoff", "leap", "ascend"],
    "悬空": ["aerial", "hanging", "float", "levitate", "hover", "jump", "fly"],
    "悬浮": ["aerial", "hanging", "float", "levitate", "hover"],
    "浮空": ["aerial", "hanging", "float", "levitate", "hover"],
    "滞空": ["aerial", "hanging", "float", "hover"],
    "垂挂": ["hanging", "hang", "aerial"],
    "飞": ["fly", "flying", "aerial", "float", "levitate"],
    "落地": ["land", "landing", "recover", "crouch", "jump"],
    "蹲": ["crouch", "crouching", "squat", "sneak", "kneel"],
    "下蹲": ["crouch", "crouching", "squat", "kneel"],
    "潜行": ["crouch", "sneak", "stealth"],
    "跪": ["kneel", "crouch", "land", "slam"],
    "转身": ["turn", "turning", "rotate", "pivot"],
    "左转": ["turn", "left"],
    "右转": ["turn", "right"],
    "施法": ["cast", "spell", "magic", "channel", "summon"],
    "魔法": ["magic", "spell", "cast", "arcane", "area"],
    "法术": ["magic", "spell", "cast"],
    "咏唱": ["cast", "spell", "channel", "magic"],
    "引导": ["channel", "cast", "spell", "power", "up"],
    "召唤": ["summon", "cast", "spell", "area", "magic"],
    "范围": ["area", "aoe", "magic", "burst"],
    "蓄力": ["power", "up", "charge", "cast", "buff", "channel"],
    "爆发": ["power", "up", "burst", "area", "release", "impact"],
    "觉醒": ["power", "up", "buff", "victory", "cast", "area"],
    "强化": ["power", "up", "buff"],
    "充能": ["power", "up", "charge"],
    "攻击": ["attack", "strike", "slash", "combo", "hit"],
    "普攻": ["attack", "slash", "combo", "1h"],
    "连击": ["combo", "attack", "slash", "cross"],
    "斩": ["slash", "attack", "sword", "cut", "strike"],
    "挥砍": ["slash", "attack", "sword", "swing", "strike"],
    "劈": ["downward", "slash", "sword", "attack", "heavy", "power"],
    "下劈": ["downward", "slash", "sword", "heavy", "high", "attack"],
    "重斩": ["power", "slash", "heavy", "sword", "attack"],
    "横扫": ["cross", "slash", "sweep", "sword", "attack", "area"],
    "十字斩": ["cross", "slash", "sword", "combo", "attack"],
    "上挑": ["high", "attack", "slash", "sword", "upper"],
    "高举": ["high", "attack", "power", "victory", "2h"],
    "剑": ["sword", "blade", "katana", "slash", "1h", "2h"],
    "刀": ["sword", "blade", "katana", "slash", "dao"],
    "长剑": ["sword", "blade", "slash", "1h", "2h"],
    "大剑": ["sword", "greatsword", "2h", "power", "slash"],
    "太刀": ["katana", "sword", "blade", "slash"],
    "盾": ["shield", "block", "guard", "sword"],
    "剑盾": ["sword", "shield", "block", "slash"],
    "枪": ["spear", "polearm", "thrust", "2h", "lance"],
    "法杖": ["staff", "magic", "cast", "spell", "2h"],
    "单手": ["1h", "onehand"],
    "双手": ["2h", "twohand", "power"],
    "格挡": ["block", "blocking", "guard", "parry", "shield"],
    "防御": ["block", "guard", "shield", "defend"],
    "举盾": ["block", "shield", "guard"],
    "受击": ["react", "hurt", "hit", "impact", "damage", "stagger"],
    "受伤": ["hurt", "react", "hit", "impact"],
    "击退": ["react", "impact", "large", "knockback"],
    "硬直": ["react", "hurt", "stagger", "impact"],
    "前面": ["front", "forward"],
    "后面": ["back", "behind", "rear"],
    "左边": ["left"],
    "右边": ["right"],
    "胜利": ["victory", "win", "cheer", "celebrate", "emote"],
    "庆祝": ["victory", "win", "cheer", "emote"],
    "挥手": ["wave", "waving", "greet", "emote", "hello"],
    "打招呼": ["wave", "greet", "emote"],
    "表情": ["emote", "wave", "victory", "win"],
    "舞": ["dance", "dancing", "emote", "spin"],
    "闪避": ["dodge", "roll", "evade", "dash"],
    "翻滚": ["roll", "dodge", "evade"],
    "砸地": ["slam", "downward", "impact", "area", "crouch", "ground"],
    "雷": ["thunder", "lightning", "magic", "power", "impact", "slam"],
    "龙卷风": ["tornado", "storm", "wind", "cast", "area", "aerial"],
    "风": ["wind", "storm", "cast", "slash"],
    "火": ["fire", "flame", "magic", "cast", "attack"],
    "冰": ["ice", "frost", "magic", "cast", "attack"],
    "龙": ["dragon", "summon", "power", "up", "cast", "area"],
}

EN_SYNONYMS = {
    "slash": ["attack", "strike", "cut", "sword"],
    "downward": ["slam", "overhead", "cleave", "heavy", "high"],
    "power": ["heavy", "strong", "charge", "burst", "buff"],
    "cross": ["combo", "sweep", "slash"],
    "cast": ["spell", "magic", "channel"],
    "spell": ["cast", "magic"],
    "magic": ["spell", "cast", "arcane"],
    "area": ["aoe", "burst", "radial", "slam"],
    "aoe": ["area", "burst", "magic"],
    "react": ["hit", "hurt", "impact", "damage"],
    "hurt": ["react", "hit", "impact"],
    "impact": ["hit", "react", "hurt", "slam"],
    "block": ["guard", "parry", "shield"],
    "guard": ["block", "idle", "stance"],
    "victory": ["win", "celebrate", "emote"],
    "win": ["victory", "emote"],
    "wave": ["greet", "emote"],
    "run": ["sprint", "jog", "locomotion"],
    "walk": ["stride", "locomotion"],
    "inplace": ["in_place"],
    "in_place": ["inplace"],
    "jump": ["leap", "takeoff", "aerial"],
    "hanging": ["aerial", "hover", "float", "levitate"],
    "crouch": ["kneel", "squat", "low"],
    "sword": ["blade", "katana", "slash"],
    "katana": ["sword", "blade", "slash"],
    "blade": ["sword", "slash"],
    "1h": ["onehand", "single"],
    "2h": ["twohand", "heavy"],
}

STOPWORDS = {
    "the", "and", "for", "with", "from", "into", "that", "this", "action", "anim", "animation",
    "clip", "motion", "fbx", "glb", "bvh", "mixamo", "mixamorig", "armature", "standing",
    "01", "02", "03", "04", "05", "06", "1", "2", "3", "a", "an", "to", "of", "in", "on", "at",
    "一个", "角色", "人物", "动作", "进行", "然后", "之后", "保持", "带有", "使用",
}

WEAPON_KEYWORDS = {
    "sword": ("sword", "slash", "blade", "katana", "greatsword", "dao", "saber"),
    "shield": ("shield", "buckler"),
    "spear": ("spear", "polearm", "lance", "halberd"),
    "staff": ("staff", "wand"),
    "axe": ("axe", "hatchet"),
    "dagger": ("dagger", "knife"),
    "hammer": ("hammer", "mace"),
    "bow": ("bow", "archery"),
}

CATEGORY_COMPAT = {
    "attack": {"combo", "cast", "skill"},
    "combo": {"attack", "cast", "skill"},
    "cast": {"attack", "skill", "emote"},
    "skill": {"cast", "attack", "combo", "emote"},
    "locomotion": {"walk", "run", "dodge"},
    "walk": {"locomotion", "run"},
    "run": {"locomotion", "walk", "dodge"},
    "idle": {"block", "crouch", "emote"},
    "crouch": {"idle", "dodge", "land"},
    "block": {"idle", "react"},
    "hit": {"react"},
    "react": {"hit"},
    "jump": {"takeoff", "aerial", "levitation", "dodge"},
    "aerial": {"levitation", "jump", "takeoff"},
    "levitation": {"aerial", "idle", "cast"},
    "takeoff": {"jump", "aerial"},
    "land": {"crouch", "jump"},
    "emote": {"idle", "cast"},
    "turn": {"idle", "locomotion"},
}

SOURCE_TYPE_BONUS = {
    "user_library": 2.2,
    "video_mocap": 2.0,
    "mixamo_builtin": 1.8,
    "demo_library": 1.2,
    "delivered_project": 0.4,
}


def load_json_safe(path, default=None):
    try:
        if path and os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as fh:
                return json.load(fh)
    except Exception:
        pass
    return default if default is not None else {}


def split_identifier(text):
    """Split CamelCase, digits/letters (1H/2H preserved), underscores, spaces, and CJK runs."""
    if not text:
        return []
    s = str(text)
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", s)
    s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", s)
    s = s.replace("\\", " ").replace("/", " ").replace("_", " ").replace("-", " ").replace(".", " ")
    raw_en = re.findall(r"[0-9]+[a-zA-Z]+|[a-zA-Z]+[0-9]*", s.lower())
    raw_zh = re.findall(r"[\u4e00-\u9fff]+", s)
    tokens = []
    for t in raw_en:
        # Strip noisy custom pack prefixes like action1a / stand2 / h30116
        m_act = re.match(r"^(action|stand|attack|run|hurt|win)\d+[a-z]?$", t)
        if m_act:
            tokens.append(m_act.group(1))
            continue
        if re.match(r"^h\d{4,}$", t):
            continue
        if len(t) >= 2 or t in ("x", "z"):
            tokens.append(t)
    for chunk in raw_zh:
        tokens.append(chunk)
        if len(chunk) >= 2:
            for i in range(len(chunk) - 1):
                tokens.append(chunk[i : i + 2])
    return tokens


def expand_tokens(text):
    """Return weighted dict {token: weight} including bilingual synonym expansion."""
    weights = {}
    if not text:
        return weights
    low = str(text).lower()
    base = split_identifier(low)
    for tok in base:
        if tok in STOPWORDS:
            continue
        weights[tok] = max(weights.get(tok, 0.0), 1.0)
        for syn in EN_SYNONYMS.get(tok, ()):
            if syn not in STOPWORDS:
                weights[syn] = max(weights.get(syn, 0.0), 0.65)
    # Match ZH phrases directly against raw string (handles unsegmented Chinese sentences)
    for zh_k, en_list in ZH_SYNONYMS.items():
        if zh_k in low:
            weights[zh_k] = max(weights.get(zh_k, 0.0), 1.15)
            for en in en_list:
                if en not in STOPWORDS:
                    weights[en] = max(weights.get(en, 0.0), 0.90)
    return weights


def detect_skeleton_type(names):
    low = [str(n).lower() for n in names if n]
    joined = " ".join(low)
    if "mixamorig" in joined:
        return "mixamo"
    if any(k in low for k in ("l_collar", "left_collar", "r_collar", "right_collar")):
        return "smpl"
    if "pelvis" in low and ("spine_01" in low or "upperarm_l" in low or "thigh_l" in low):
        return "ue5_mannequin"
    if "bip01 pelvis" in joined or "bip001 pelvis" in joined:
        return "biped"
    if "lfemur" in low or "rfemur" in low or "lowerback" in low:
        return "cmu"
    if "hips" in low and ("leftupperarm" in low or "leftarm" in low):
        return "humanoid"
    return "unknown"


def has_finger_names(names):
    for n in names:
        low = str(n).lower()
        if any(k in low for k in ("thumb1", "thumb_1", "index1", "index_1", "handindex", "handthumb", "middle1", "middle_1")):
            return True
    return False


def probe_bvh(path):
    joints = []
    frames = 0
    frame_time = 0.0
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for i, line in enumerate(fh):
                if i > 12000:
                    break
                st = line.strip()
                if st.startswith(("ROOT ", "JOINT ")):
                    parts = st.split()
                    if len(parts) >= 2:
                        joints.append(parts[1])
                elif st.startswith("Frames:"):
                    try:
                        frames = int(st.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                elif st.startswith("Frame Time:"):
                    try:
                        frame_time = float(st.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                    break
    except Exception:
        return None
    if not joints:
        return None
    fps = round(1.0 / frame_time, 2) if frame_time > 1e-6 else 30.0
    dur = round(frames * frame_time, 3) if (frames > 0 and frame_time > 0) else 0.0
    return {
        "valid": True,
        "jointCount": len(joints),
        "skeletonType": detect_skeleton_type(joints),
        "hasFingers": has_finger_names(joints),
        "fps": fps,
        "clips": [{"name": os.path.splitext(os.path.basename(path))[0], "durationSec": dur, "frameCount": frames}],
    }


def probe_glb(path):
    try:
        with open(path, "rb") as fh:
            header = fh.read(12)
            if len(header) < 12:
                return None
            magic, _version, _length = struct.unpack("<4sII", header)
            if magic != b"glTF":
                return None
            chunk_hdr = fh.read(8)
            if len(chunk_hdr) < 8:
                return None
            chunk_len, chunk_type = struct.unpack("<II", chunk_hdr)
            if chunk_type != 0x4E4F534A or chunk_len > 64 * 1024 * 1024:
                return None
            doc = json.loads(fh.read(chunk_len).decode("utf-8", errors="ignore"))
    except Exception:
        return None

    nodes = doc.get("nodes") or []
    skins = doc.get("skins") or []
    accessors = doc.get("accessors") or []
    anims = doc.get("animations") or []
    joint_names = []
    if skins and isinstance(skins[0], dict):
        for j_idx in skins[0].get("joints") or []:
            if isinstance(j_idx, int) and 0 <= j_idx < len(nodes):
                joint_names.append(nodes[j_idx].get("name") or "")
    if not joint_names:
        joint_names = [n.get("name") or "" for n in nodes if isinstance(n, dict)]

    clips = []
    for idx, anim in enumerate(anims):
        if not isinstance(anim, dict):
            continue
        name = str(anim.get("name") or f"anim_{idx + 1}").strip()
        max_t = 0.0
        for samp in anim.get("samplers") or []:
            inp = samp.get("input") if isinstance(samp, dict) else None
            if isinstance(inp, int) and 0 <= inp < len(accessors):
                mx = accessors[inp].get("max")
                if isinstance(mx, list) and mx:
                    try:
                        max_t = max(max_t, float(mx[0]))
                    except (TypeError, ValueError):
                        pass
        clips.append({"name": name, "durationSec": round(max_t, 3), "frameCount": int(round(max_t * 30.0))})

    return {
        "valid": True,
        "jointCount": len(joint_names),
        "skeletonType": detect_skeleton_type(joint_names),
        "hasFingers": has_finger_names(joint_names),
        "fps": 30.0,
        "clips": clips,
    }


def probe_fbx(path):
    try:
        with open(path, "rb") as fh:
            head = fh.read(32)
            # Peek ASCII strings in first 64 KB for lightweight skeleton/finger hints
            sample = fh.read(65536)
    except Exception:
        return None
    if len(head) < 16:
        return None
    is_bin = head.startswith(b"Kaydara FBX Binary")
    is_ascii = head.lstrip().startswith((b"; FBX", b"FBXHeaderExtension"))
    if not (is_bin or is_ascii):
        return None
    text_hint = sample.decode("latin-1", errors="ignore").lower()
    skel = "mixamo" if "mixamorig" in text_hint else ("ue5_mannequin" if "spine_01" in text_hint else "unknown")
    fingers = any(k in text_hint for k in ("handthumb1", "handindex1", "thumb_01", "index_01"))
    return {
        "valid": True,
        "jointCount": 0,
        "skeletonType": skel,
        "hasFingers": fingers,
        "fps": 30.0,
        "clips": [{"name": os.path.splitext(os.path.basename(path))[0], "durationSec": 0.0, "frameCount": 0}],
    }


def probe_file(path, cache):
    try:
        st = os.stat(path)
    except OSError:
        return None
    if st.st_size < 128:
        return None
    key = os.path.normcase(os.path.abspath(path))
    cached = cache.get(key)
    if isinstance(cached, dict) and cached.get("mtime_ns") == st.st_mtime_ns and cached.get("size") == st.st_size:
        return cached.get("meta")
    ext = os.path.splitext(path)[1].lower()
    if ext == ".bvh":
        meta = probe_bvh(path)
    elif ext == ".glb":
        meta = probe_glb(path)
    elif ext == ".fbx":
        meta = probe_fbx(path)
    else:
        meta = None
    if meta is not None:
        meta["sizeBytes"] = st.st_size
        cache[key] = {"mtime_ns": st.st_mtime_ns, "size": st.st_size, "meta": meta}
    return meta


def infer_semantics(text):
    toks = set(expand_tokens(text).keys())
    raw_toks = set(split_identifier(text))
    # Category inference (most specific first)
    if raw_toks & {"react", "hurt", "impact", "damage", "stagger", "death", "die"}:
        cat = "hit"
    elif raw_toks & {"block", "parry"} or ("guard" in raw_toks and "idle" not in raw_toks):
        cat = "block"
    elif raw_toks & {"cast", "spell", "magic", "summon", "channel"}:
        cat = "cast"
    elif raw_toks & {"slash", "attack", "combo", "strike", "punch", "kick", "thrust", "cleave"}:
        cat = "attack"
    elif raw_toks & {"power", "buff", "charge", "taunt", "roar"} and not (raw_toks & {"slash", "attack"}):
        cat = "cast"
    elif raw_toks & {"jump", "leap", "takeoff", "ascend"}:
        cat = "jump"
    elif raw_toks & {"hanging", "hang", "levitate", "levitation", "float", "hover", "aerial", "fly"}:
        cat = "aerial"
    elif raw_toks & {"land", "landing"}:
        cat = "land"
    elif raw_toks & {"run", "sprint", "jog"}:
        cat = "run"
    elif raw_toks & {"walk", "stride"}:
        cat = "walk"
    elif raw_toks & {"turn", "pivot"}:
        cat = "turn"
    elif raw_toks & {"crouch", "kneel", "squat", "sneak"}:
        cat = "crouch"
    elif raw_toks & {"wave", "victory", "win", "cheer", "dance", "emote"}:
        cat = "emote"
    elif raw_toks & {"dodge", "roll", "evade", "dash"}:
        cat = "dodge"
    elif raw_toks & {"idle", "stand", "standing", "breathe"}:
        cat = "idle"
    else:
        cat = "other"

    weapons = []
    for wname, kws in WEAPON_KEYWORDS.items():
        if raw_toks & set(kws):
            weapons.append(wname)
    weapon_hint = weapons[0] if weapons else ""

    is_two_hand = bool(raw_toks & {"2h", "twohand", "greatsword"})
    is_one_hand = bool(raw_toks & {"1h", "onehand"})
    handedness = "2h" if is_two_hand else ("1h" if is_one_hand else "")

    loop_hint = (
        ("idle" in raw_toks and "to" not in raw_toks)
        or cat in ("walk", "run", "aerial")
        or ("loop" in raw_toks)
        or ("hanging" in raw_toks)
    )
    pose_mode = "aerial" if cat == "aerial" or bool(raw_toks & {"hanging", "hover", "float", "levitate", "aerial", "fly"}) else "grounded"
    in_place_hint = bool(raw_toks & {"inplace", "in_place", "idle", "standing", "block", "crouch"})
    return {
        "category": cat,
        "weaponHint": weapon_hint,
        "weapons": weapons,
        "handedness": handedness,
        "loopHint": loop_hint,
        "poseMode": pose_mode,
        "inPlaceHint": in_place_hint,
        "tokens": sorted(toks),
    }


def load_sidecar_catalog(root_dir):
    out = {}
    for fname in ("catalog.json", "manifest.json", "motion-catalog.json"):
        doc = load_json_safe(os.path.join(root_dir, fname), None)
        if not isinstance(doc, dict):
            continue
        entries = doc.get("clips") if isinstance(doc.get("clips"), (list, dict)) else doc
        if isinstance(entries, dict):
            for k, v in entries.items():
                if isinstance(v, dict):
                    out[str(k).lower()] = v
        elif isinstance(entries, list):
            for v in entries:
                if isinstance(v, dict):
                    key = v.get("file") or v.get("fileName") or v.get("id") or v.get("name")
                    if key:
                        out[str(key).lower()] = v
    return out


def rel_path_safe(abs_path, base_dir):
    try:
        return os.path.relpath(abs_path, base_dir).replace("\\", "/")
    except ValueError:
        return abs_path.replace("\\", "/")


def resolve_roots(cfg, base_dir):
    roots = []
    seen = set()

    def add_root(raw, source_type, delivered_only=False):
        if not raw:
            return
        p = raw if os.path.isabs(raw) else os.path.normpath(os.path.join(base_dir, raw))
        norm = os.path.normcase(os.path.abspath(p))
        if norm in seen or not os.path.isdir(p):
            return
        seen.add(norm)
        roots.append((p, source_type, delivered_only))

    lib_raw = str(cfg.get("libraryDir") or "inputs/motion-library").strip()
    for part in re.split(r"[,;]+", lib_raw):
        add_root(part.strip(), "user_library")

    for extra in cfg.get("extraRoots") or []:
        if isinstance(extra, str):
            add_root(extra.strip(), "user_library")

    if cfg.get("includeVideoCache", True):
        add_root("inputs/video-mocap-cache", "video_mocap")

    if cfg.get("includeBuiltinLibraries", True):
        sibling_mixamo = os.path.normpath(os.path.join(base_dir, "..", "four-view-3d-mixamo"))
        if os.path.isdir(sibling_mixamo):
            for name in sorted(os.listdir(sibling_mixamo)):
                if name.lower().startswith("mixamo-animations"):
                    add_root(os.path.join(sibling_mixamo, name), "mixamo_builtin")
            add_root(os.path.join(sibling_mixamo, "demo-assets", "animations"), "demo_library")

    if cfg.get("includeDelivered", False):
        add_root("projects", "delivered_project", delivered_only=True)

    return roots


def scan_library(roots, base_dir, cache):
    entries = []
    seen_files = set()
    seen_fingerprints = set()
    for root_dir, source_type, delivered_only in roots:
        catalog_map = load_sidecar_catalog(root_dir)
        for cur, dirs, files in os.walk(root_dir):
            dirs[:] = sorted(d for d in dirs if d.lower() not in SKIP_DIR_NAMES and not d.startswith("."))
            cur_norm = cur.replace("\\", "/").lower()
            if delivered_only and "/03_delivery" not in cur_norm:
                continue
            for fn in sorted(files):
                ext = os.path.splitext(fn)[1].lower()
                if ext not in SUPPORTED_EXTS or fn.startswith("."):
                    continue
                abs_p = os.path.abspath(os.path.join(cur, fn))
                fkey = os.path.normcase(abs_p)
                if fkey in seen_files:
                    continue
                seen_files.add(fkey)

                meta = probe_file(abs_p, cache)
                if not meta or not meta.get("valid"):
                    continue
                fp = (fn.lower(), int(meta.get("sizeBytes") or 0))
                if fp[1] > 0 and fp in seen_fingerprints:
                    continue
                seen_fingerprints.add(fp)
                clips = meta.get("clips") or []
                if ext == ".glb" and not clips:
                    # Skip static non-animated GLB character/prop meshes
                    continue
                if not clips:
                    clips = [{"name": os.path.splitext(fn)[0], "durationSec": 0.0, "frameCount": 0}]

                stem = os.path.splitext(fn)[0]
                sidecar = load_json_safe(os.path.join(cur, stem + ".meta.json"), {})
                cat_ov = catalog_map.get(fn.lower()) or catalog_map.get(stem.lower()) or {}
                override = {}
                override.update(cat_ov if isinstance(cat_ov, dict) else {})
                override.update(sidecar if isinstance(sidecar, dict) else {})

                folder_hint = os.path.basename(cur)
                extra_tags = []
                for k in ("tags", "tagsZh", "keywords"):
                    vals = override.get(k)
                    if isinstance(vals, list):
                        extra_tags.extend(str(v) for v in vals if v)
                    elif isinstance(vals, str):
                        extra_tags.append(vals)
                if override.get("notes"):
                    extra_tags.append(str(override["notes"]))
                if override.get("prompt"):
                    extra_tags.append(str(override["prompt"]))

                rel_p = rel_path_safe(abs_p, base_dir)
                multi_clip = len(clips) > 1
                for cinfo in clips:
                    cname = str(cinfo.get("name") or stem).strip()
                    search_text = " ".join(p for p in (stem, cname if multi_clip else "", folder_hint, " ".join(extra_tags)) if p)
                    sem = infer_semantics(search_text)
                    entry_id = f"{stem}__{cname}" if multi_clip and cname.lower() != stem.lower() else stem
                    entry_id = re.sub(r"[^a-zA-Z0-9._-]+", "_", entry_id).strip("_")
                    raw_tags = sorted(set(split_identifier(stem) + (split_identifier(cname) if multi_clip else []) + extra_tags))
                    entries.append({
                        "id": entry_id,
                        "fileName": fn,
                        "stem": stem,
                        "clipName": cname if multi_clip else "",
                        "ext": ext.lstrip("."),
                        "relPath": rel_p,
                        "absPath": abs_p.replace("\\", "/"),
                        "sourceType": str(override.get("sourceType") or source_type),
                        "category": str(override.get("category") or sem["category"]).lower(),
                        "weaponHint": str(override.get("weaponType") or override.get("weaponHint") or sem["weaponHint"]).lower(),
                        "handedness": str(override.get("handedness") or sem["handedness"]).lower(),
                        "loopHint": bool(override.get("loop")) if "loop" in override else sem["loopHint"],
                        "poseMode": str(override.get("poseMode") or sem["poseMode"]).lower(),
                        "inPlaceHint": bool(override.get("inPlace")) if "inPlace" in override else sem["inPlaceHint"],
                        "durationSec": float(override.get("durationSec") or cinfo.get("durationSec") or 0.0),
                        "fps": float(override.get("fps") or meta.get("fps") or 30.0),
                        "frameCount": int(override.get("frameCount") or cinfo.get("frameCount") or 0),
                        "skeletonType": str(override.get("skeletonType") or meta.get("skeletonType") or "unknown"),
                        "hasFingers": bool(meta.get("hasFingers", False)),
                        "quality": float(override.get("quality") or 0.0),
                        "tags": raw_tags[:16],
                        "_tokenSet": set(sem["tokens"]),
                        "_rawTokenSet": set(split_identifier(search_text)),
                        "_lowerNames": {fn.lower(), stem.lower(), entry_id.lower(), cname.lower(), rel_p.lower()},
                    })
    entries.sort(key=lambda e: (e["sourceType"], e["fileName"].lower(), e["clipName"].lower()))
    return entries


def compute_idf(entries):
    n_docs = max(1, len(entries))
    df = Counter()
    for e in entries:
        for tok in e["_tokenSet"]:
            df[tok] += 1
    return {tok: math.log(1.0 + (n_docs - freq + 0.5) / (freq + 0.5)) for tok, freq in df.items()}


def score_entry(entry, q_weights, q_raw_lower, q_cat, q_weapon_enabled, q_weapon_type, q_loop, q_pose_mode, idf):
    # Exact filename / stem / clipName / relPath match
    if q_raw_lower and q_raw_lower in entry["_lowerNames"]:
        return 30.0, ["exact_match"]

    tok_score = 0.0
    matched = []
    doc_raw = entry["_rawTokenSet"]
    doc_exp = entry["_tokenSet"]
    for tok, w in q_weights.items():
        if tok in doc_raw:
            tok_score += w * (1.2 + idf.get(tok, 1.0))
            matched.append(tok)
        elif tok in doc_exp:
            tok_score += w * 0.72 * (1.0 + idf.get(tok, 0.8))
            matched.append(tok)

    # Mild substring boost when user specifies a partial clip filename like "Downward_Slash"
    if q_raw_lower and len(q_raw_lower) >= 4 and (q_raw_lower in entry["fileName"].lower() or q_raw_lower in entry["stem"].lower()):
        tok_score += 8.0
        matched.append("name_substring")

    if tok_score <= 0.0 and not q_cat:
        return 0.0, []

    bonus = SOURCE_TYPE_BONUS.get(entry["sourceType"], 0.5)
    ecat = entry["category"]
    if q_cat:
        if ecat == q_cat:
            bonus += 2.2
        elif ecat in CATEGORY_COMPAT.get(q_cat, set()):
            bonus += 0.9

    ew = entry["weaponHint"]
    if q_weapon_enabled is True:
        if q_weapon_type and ew and (ew in q_weapon_type or q_weapon_type in ew):
            bonus += 2.6
        elif ew in ("sword", "spear", "staff", "axe", "dagger", "hammer"):
            bonus += 1.5
    elif q_weapon_enabled is False:
        if ew in ("sword", "shield", "spear", "axe", "dagger", "hammer") and ecat in ("attack", "combo", "block"):
            bonus -= 3.8

    if q_loop is True:
        if entry["loopHint"]:
            bonus += 1.3
    elif q_loop is False:
        if ecat == "idle" and q_cat in ("attack", "combo", "cast", "jump"):
            bonus -= 1.5

    if q_pose_mode == "aerial":
        if entry["poseMode"] == "aerial" or ecat in ("aerial", "jump", "takeoff"):
            bonus += 2.0
    elif q_pose_mode == "grounded" and entry["poseMode"] == "aerial":
        bonus -= 1.2

    if entry["quality"] > 0:
        bonus += (entry["quality"] - 3.0) * 0.4

    # Slight normalization so very long filenames don't drown out crisp exact clips
    norm_factor = 1.0 + 0.025 * max(0, len(doc_raw) - 6)
    total = (tok_score / norm_factor) + (bonus if tok_score > 0.0 else bonus * 0.35)
    return round(total, 3), sorted(set(matched))[:10]


def strip_internal(entry, score=None, matched=None):
    out = {k: v for k, v in entry.items() if not k.startswith("_")}
    if score is not None:
        out["score"] = score
    if matched is not None:
        out["matchedTerms"] = matched
    return out


def query_entries(entries, idf, query_text="", category="", weapon_enabled=None, weapon_type="", loop=None, pose_mode="", top_k=10):
    q_weights = expand_tokens(f"{query_text} {category} {weapon_type}")
    q_raw = str(query_text or "").strip().lower()
    q_cat = str(category or "").strip().lower()
    q_wtype = str(weapon_type or "").strip().lower()
    q_pose = str(pose_mode or "").strip().lower()
    scored = []
    for e in entries:
        sc, matched = score_entry(e, q_weights, q_raw, q_cat, weapon_enabled, q_wtype, loop, q_pose, idf)
        if sc > 0.5:
            scored.append((sc, matched, e))
    scored.sort(key=lambda item: (-item[0], -SOURCE_TYPE_BONUS.get(item[2]["sourceType"], 0.0), item[2]["fileName"].lower()))
    return [strip_internal(e, score=sc, matched=m) for sc, m, e in scored[: max(1, int(top_k))]]


def main():
    parser = argparse.ArgumentParser(description="Index and search 3D motion libraries (FBX/GLB/BVH)")
    parser.add_argument("--config", help="Path to JSON config file")
    parser.add_argument("--library-dir", default="inputs/motion-library", help="Primary motion library directory")
    parser.add_argument("--query", default="", help="Free-text ZH/EN search query")
    parser.add_argument("--category", default="", help="Optional category filter")
    parser.add_argument("--top-k", type=int, default=15, help="Maximum ranked matches to return")
    parser.add_argument("--no-builtin", action="store_true", help="Skip sibling Mixamo libraries")
    parser.add_argument("--out", default="", help="Optional output JSON report path")
    args = parser.parse_args()

    base_dir = os.getcwd()
    if args.config:
        cfg = load_json_safe(args.config, {})
    else:
        cfg = {
            "libraryDir": args.library_dir,
            "includeBuiltinLibraries": not args.no_builtin,
            "brief": args.query,
            "category": args.category,
            "topK": args.top_k,
            "outIndex": args.out,
        }

    cache_path = str(cfg.get("cachePath") or "").strip()
    if not cache_path:
        primary_lib = re.split(r"[,;]+", str(cfg.get("libraryDir") or "inputs/motion-library"))[0].strip()
        if primary_lib:
            p_abs = primary_lib if os.path.isabs(primary_lib) else os.path.join(base_dir, primary_lib)
            if os.path.isdir(p_abs):
                cache_path = os.path.join(p_abs, ".motion-index-cache.json")
    cache = load_json_safe(cache_path, {}) if cache_path else {}
    if not isinstance(cache, dict):
        cache = {}

    roots = resolve_roots(cfg, base_dir)
    entries = scan_library(roots, base_dir, cache)
    idf = compute_idf(entries)

    if cache_path and os.path.isdir(os.path.dirname(os.path.abspath(cache_path))):
        try:
            with open(cache_path, "w", encoding="utf-8") as cf:
                json.dump(cache, cf, ensure_ascii=False)
        except OSError:
            pass

    by_cat = Counter(e["category"] for e in entries)
    by_src = Counter(e["sourceType"] for e in entries)

    top_k = int(cfg.get("topK") or 20)
    min_score = float(cfg.get("minScore") or 3.0)
    brief = str(cfg.get("brief") or "").strip()
    pose_mode = str(cfg.get("poseMode") or "").strip().lower()
    w_enabled = cfg.get("weaponEnabled") if "weaponEnabled" in cfg else None
    w_type = str(cfg.get("weaponType") or "").strip().lower()

    if brief or cfg.get("category"):
        shortlist = query_entries(
            entries, idf,
            query_text=brief,
            category=str(cfg.get("category") or ""),
            weapon_enabled=w_enabled,
            weapon_type=w_type,
            pose_mode=pose_mode,
            top_k=top_k,
        )
    else:
        shortlist = [strip_internal(e, score=round(SOURCE_TYPE_BONUS.get(e["sourceType"], 0.5), 2), matched=[]) for e in entries[:top_k]]

    query_results = {}
    for q in cfg.get("queries") or []:
        if not isinstance(q, dict):
            continue
        qid = str(q.get("id") or q.get("query") or f"q_{len(query_results) + 1}")
        hits = query_entries(
            entries, idf,
            query_text=str(q.get("query") or q.get("sourceClipFile") or ""),
            category=str(q.get("category") or ""),
            weapon_enabled=q.get("weaponEnabled", w_enabled),
            weapon_type=str(q.get("weaponType") or w_type),
            loop=q.get("loop") if "loop" in q else None,
            pose_mode=str(q.get("poseMode") or pose_mode),
            top_k=int(q.get("topK") or 5),
        )
        best = hits[0] if (hits and hits[0]["score"] >= min_score) else None
        query_results[qid] = {"best": best, "candidates": hits}

    # Compact catalog for deterministic lookup inside stage1 without bloating prompt context
    compact_clips = [
        {
            "id": e["id"],
            "fileName": e["fileName"],
            "clipName": e["clipName"],
            "relPath": e["relPath"],
            "absPath": e["absPath"],
            "sourceType": e["sourceType"],
            "category": e["category"],
            "weaponHint": e["weaponHint"],
            "loopHint": e["loopHint"],
            "poseMode": e["poseMode"],
            "durationSec": e["durationSec"],
            "fps": e["fps"],
            "skeletonType": e["skeletonType"],
            "tags": e["tags"][:8],
        }
        for e in entries
    ]

    result = {
        "ok": True,
        "totalClips": len(entries),
        "rootsScanned": [{"path": rel_path_safe(r, base_dir), "sourceType": st} for r, st, _ in roots],
        "byCategory": dict(sorted(by_cat.items())),
        "bySourceType": dict(sorted(by_src.items())),
        "minScore": min_score,
        "topMatches": shortlist,
        "queryResults": query_results,
        "clips": compact_clips,
    }

    out_path = str(cfg.get("outIndex") or "").strip()
    if out_path:
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as of:
            json.dump(result, of, ensure_ascii=False, indent=2)

    print(json.dumps({
        "ok": True,
        "totalClips": len(entries),
        "roots": len(roots),
        "bySourceType": dict(sorted(by_src.items())),
        "topMatch": {k: shortlist[0][k] for k in ("fileName", "relPath", "category", "score") if k in shortlist[0]} if shortlist else None,
        "outIndex": out_path,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
