"""把「只有关节节点、没有蒙皮」的 glTF 动作文件并入角色 .glb（按节点名重定向动画通道）。

一些工具导出的动作 .glb 只含骨骼节点和动画，没有 skin。Blender 导入后这些节点会变成空物体而不是骨架，
无法直接重定向。此时把动画通道按同名节点挂到角色文件里，再交给 Blender 原生 glTF 导入器处理坐标轴转换。
"""

import json
import struct

_JSON, _BIN = 0x4E4F534A, 0x004E4942


def read_glb(path):
    with open(path, "rb") as fh:
        data = fh.read()
    magic, _version, _length = struct.unpack_from("<III", data, 0)
    if magic != 0x46546C67:
        raise ValueError("不是 GLB 文件：%s" % path)
    offset, doc, binary = 12, None, b""
    while offset < len(data):
        size, kind = struct.unpack_from("<II", data, offset)
        chunk = data[offset + 8:offset + 8 + size]
        if kind == _JSON:
            doc = json.loads(chunk.decode("utf-8"))
        elif kind == _BIN:
            binary = chunk
        offset += 8 + size
    return doc, binary


def write_glb(path, doc, binary):
    js = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    js += b" " * (-len(js) % 4)
    binary += b"\x00" * (-len(binary) % 4)
    total = 12 + 8 + len(js) + (8 + len(binary) if binary else 0)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<III", 0x46546C67, 2, total))
        fh.write(struct.pack("<II", len(js), _JSON) + js)
        if binary:
            fh.write(struct.pack("<II", len(binary), _BIN) + binary)


def is_skinless_animation(path):
    """动作文件是 GLB、含动画但没有 skin 时返回 True。"""
    if not path.lower().endswith(".glb"):
        return False
    doc, _ = read_glb(path)
    return bool(doc.get("animations")) and not doc.get("skins")


def merge_animation(char_path, anim_path, out_path):
    """把 anim_path 的动画按节点名并入 char_path，写出 out_path，返回成功映射的通道数。"""
    char, cbin = read_glb(char_path)
    anim, abin = read_glb(anim_path)
    if len(char.get("buffers", [])) > 1 or len(anim.get("buffers", [])) > 1:
        raise ValueError("暂不支持多 buffer 的 GLB")
    base = len(cbin) + (-len(cbin) % 4)
    merged_bin = cbin + b"\x00" * (base - len(cbin)) + abin

    view_map, acc_map = {}, {}
    views = char.setdefault("bufferViews", [])
    accessors = char.setdefault("accessors", [])

    def map_accessor(idx):
        if idx not in acc_map:
            acc = dict(anim["accessors"][idx])
            v = acc.get("bufferView")
            if v is not None:
                if v not in view_map:
                    view = dict(anim["bufferViews"][v])
                    view["buffer"] = 0
                    view["byteOffset"] = view.get("byteOffset", 0) + base
                    views.append(view)
                    view_map[v] = len(views) - 1
                acc["bufferView"] = view_map[v]
            accessors.append(acc)
            acc_map[idx] = len(accessors) - 1
        return acc_map[idx]

    by_name = {n.get("name"): i for i, n in enumerate(char.get("nodes", [])) if n.get("name")}
    mapped = 0
    for src in anim.get("animations", []):
        samplers, channels, sampler_map = [], [], {}
        for ch in src.get("channels", []):
            node_name = anim["nodes"][ch["target"]["node"]].get("name")
            if node_name not in by_name:
                continue
            si = ch["sampler"]
            if si not in sampler_map:
                s = dict(src["samplers"][si])
                s["input"], s["output"] = map_accessor(s["input"]), map_accessor(s["output"])
                samplers.append(s)
                sampler_map[si] = len(samplers) - 1
            channels.append({"sampler": sampler_map[si], "target": {"node": by_name[node_name], "path": ch["target"]["path"]}})
            mapped += 1
        if channels:
            char.setdefault("animations", []).append({"name": src.get("name", "Action"), "samplers": samplers, "channels": channels})

    if not char.get("buffers"):
        char["buffers"] = [{}]
    char["buffers"][0]["byteLength"] = len(merged_bin)
    char["buffers"][0].pop("uri", None)
    write_glb(out_path, char, merged_bin)
    return mapped
