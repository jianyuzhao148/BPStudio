"""阶段 1a：在 Blender 中把 Mixamo 动作套到角色上，按固定正交机位逐帧渲染多通道素材。

输出（均位于配置的 outDir 下）：
  passes/base/fNNN.png    Workbench 着色底图（RGBA，透明背景，作为重绘起点并提供轮廓遮罩）
  passes/depth/fNNN.png   深度图（近白远暗）
  passes/normal/fNNN.png  相机空间法线（仅用于推导线稿）
  render-report.json      帧号、骨骼 2D 坐标、脚底锚点、机位参数

用法：blender --background --factory-startup --python-exit-code 1 --python scripts/render_passes.py -- --config <run-config.json>
仅依赖 Blender 4.2+ 自带的 glTF / FBX 导入器，无需第三方插件。
"""

import math
import os
import re
import sys

import bpy
import numpy as np
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Quaternion, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import glb_merge  # noqa: E402
from img_io import frame_name, load_config, write_json  # noqa: E402

_PREFIX = re.compile(r"^.*?mixamorig\d*[:_]", re.IGNORECASE)


def norm_bone(name):
    """统一 mixamorig:Hips / mixamorig1:Hips / mixamorig_Hips 等命名。"""
    return _PREFIX.sub("", name).split(":")[-1].lower()


def import_model(path):
    before_objs = set(bpy.data.objects)
    before_acts = set(bpy.data.actions)
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    else:
        raise RuntimeError("不支持的模型格式：%s（仅支持 .glb / .gltf / .fbx）" % path)
    objs = [o for o in bpy.data.objects if o not in before_objs]
    acts = [a for a in bpy.data.actions if a not in before_acts]
    return objs, acts


def pick_armature(objs):
    arms = [o for o in objs if o.type == "ARMATURE"]
    return max(arms, key=lambda a: len(a.data.bones)) if arms else None


def find_action(arm, new_actions):
    ad = arm.animation_data if arm else None
    if ad and ad.action:
        return ad.action
    if ad:
        for track in ad.nla_tracks:
            for strip in track.strips:
                if strip.action:
                    return strip.action
    return new_actions[0] if new_actions else None


def assign_action(arm, action):
    ad = arm.animation_data or arm.animation_data_create()
    for track in ad.nla_tracks:
        track.mute = True
    ad.action = action
    slots = getattr(action, "slots", None)
    if hasattr(ad, "action_slot") and ad.action_slot is None and slots and len(slots):
        ad.action_slot = slots[0]


def bone_by_norm(arm, key):
    for b in arm.data.bones:
        if norm_bone(b.name) == key:
            return b
    return None


def facing_dir(arm):
    """由左右大腿（或上臂）推算角色正前方（世界 XY 平面）。"""
    for left, right in (("leftupleg", "rightupleg"), ("leftarm", "rightarm")):
        lb, rb = bone_by_norm(arm, left), bone_by_norm(arm, right)
        if lb and rb:
            r = (arm.matrix_world @ rb.head_local) - (arm.matrix_world @ lb.head_local)
            fwd = Vector((-r.y, r.x, 0.0))
            if fwd.length > 1e-6:
                return fwd.normalized()
    return Vector((0.0, -1.0, 0.0))


class Retargeter:
    """世界空间旋转增量重定向（沿用 four-view-3d-mixamo/retarget_mixamo_to_tripo.py 的算法，按名称归一化匹配骨骼）。"""

    def __init__(self, dst, src, lock_root_xy):
        self.dst, self.src, self.lock = dst, src, lock_root_xy
        smap = {norm_bone(b.name): b.name for b in src.data.bones}
        pairs = [(b.name, smap[norm_bone(b.name)]) for b in dst.data.bones if norm_bone(b.name) in smap]
        depth = lambda n: len(dst.data.bones[n].parent_recursive)  # noqa: E731
        self.pairs = sorted(pairs, key=lambda p: depth(p[0]))
        if len(self.pairs) < 5:
            raise RuntimeError("角色骨架与动作骨架仅匹配到 %d 根骨骼，请确认两者都是 Mixamo 命名骨架" % len(self.pairs))
        fs, fd = facing_dir(src), facing_dir(dst)
        ang = math.atan2(fs.x * fd.y - fs.y * fd.x, fs.dot(fd))
        self.facing = Quaternion((0.0, 0.0, 1.0), round(ang / (math.pi / 2)) * (math.pi / 2))
        dq, sq = dst.matrix_world.to_quaternion(), src.matrix_world.to_quaternion()
        self.src_mw_q = sq
        self.dst_rest = {d: (dq @ dst.data.bones[d].matrix_local.to_quaternion()).normalized() for d, _ in self.pairs}
        self.src_rest = {s: (sq @ src.data.bones[s].matrix_local.to_quaternion()).normalized() for _, s in self.pairs}
        self.hips = next(((d, s) for d, s in self.pairs if norm_bone(d) == "hips"), None)
        if self.hips:
            d, s = self.hips
            self.dst_hips_rest = dst.matrix_world @ dst.data.bones[d].head_local
            self.src_hips_rest = src.matrix_world @ src.data.bones[s].head_local
            self.hip_scale = max(0.05, self.dst_hips_rest.z / max(1e-4, self.src_hips_rest.z))
        for d, _ in self.pairs:
            pb = dst.pose.bones[d]
            pb.rotation_mode = "QUATERNION"
            pb.location = (0.0, 0.0, 0.0)
            pb.scale = (1.0, 1.0, 1.0)

    def apply(self):
        """在 scene.frame_set 之后调用：把源骨架当前姿势写入目标骨架。"""
        dst, src, fq = self.dst, self.src, self.facing
        if self.hips:
            d, s = self.hips
            delta = fq.to_matrix() @ ((src.matrix_world @ src.pose.bones[s].head - self.src_hips_rest) * self.hip_scale)
            if self.lock:
                delta.x = delta.y = 0.0
            rest_m3 = (dst.matrix_world @ dst.data.bones[d].matrix_local).to_3x3()
            dst.pose.bones[d].location = rest_m3.inverted() @ delta
        world = {}
        for d, s in self.pairs:
            cur = (self.src_mw_q @ src.pose.bones[s].matrix.to_quaternion()).normalized()
            desired = (fq @ cur @ self.src_rest[s].inverted() @ fq.inverted() @ self.dst_rest[d]).normalized()
            world[d] = desired
            parent = dst.data.bones[d].parent
            if parent and parent.name in world:
                rest_rel = self.dst_rest[parent.name].inverted() @ self.dst_rest[d]
                local = rest_rel.inverted() @ (world[parent.name].inverted() @ desired)
            else:
                local = self.dst_rest[d].inverted() @ desired
            dst.pose.bones[d].rotation_quaternion = local.normalized()


def world_verts(meshes):
    dg = bpy.context.evaluated_depsgraph_get()
    chunks = []
    for obj in meshes:
        ev = obj.evaluated_get(dg)
        me = ev.to_mesh()
        n = len(me.vertices)
        if n:
            co = np.empty(n * 3, dtype=np.float64)
            me.vertices.foreach_get("co", co)
            m = np.array(ev.matrix_world)
            chunks.append(co.reshape(n, 3) @ m[:3, :3].T + m[:3, 3])
        ev.to_mesh_clear()
    return np.concatenate(chunks) if chunks else np.zeros((0, 3))


def emission_material(name, build):
    mat = bpy.data.materials.new(name)
    if not mat.node_tree:  # Blender 6.0 起材质始终使用节点
        mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    emit = nt.nodes.new("ShaderNodeEmission")
    emit.inputs["Strength"].default_value = 1.0
    nt.links.new(emit.outputs[0], out.inputs["Surface"])
    nt.links.new(build(nt), emit.inputs["Color"])
    return mat


def depth_material(near, far):
    def build(nt):
        cam = nt.nodes.new("ShaderNodeCameraData")
        rng = nt.nodes.new("ShaderNodeMapRange")
        rng.inputs["From Min"].default_value = near
        rng.inputs["From Max"].default_value = far
        rng.inputs["To Min"].default_value = 1.0
        rng.inputs["To Max"].default_value = 0.15
        nt.links.new(cam.outputs[1], rng.inputs["Value"])  # View Z Depth
        return rng.outputs["Result"]
    return emission_material("BP_Depth", build)


def normal_material():
    def build(nt):
        geo = nt.nodes.new("ShaderNodeNewGeometry")
        vt = nt.nodes.new("ShaderNodeVectorTransform")
        vt.vector_type, vt.convert_from, vt.convert_to = "NORMAL", "WORLD", "CAMERA"
        mad = nt.nodes.new("ShaderNodeVectorMath")
        mad.operation = "MULTIPLY_ADD"
        mad.inputs[1].default_value = (0.5, 0.5, 0.5)
        mad.inputs[2].default_value = (0.5, 0.5, 0.5)
        nt.links.new(geo.outputs["Normal"], vt.inputs["Vector"])
        nt.links.new(vt.outputs["Vector"], mad.inputs[0])
        return mad.outputs["Vector"]
    return emission_material("BP_Normal", build)


def set_engine(scene, preferred):
    candidates = ["CYCLES"] if preferred == "cycles" else ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "CYCLES"]
    for engine in candidates:
        try:
            scene.render.engine = engine
        except TypeError:
            continue
        if engine == "CYCLES":
            scene.cycles.samples = 16
            scene.cycles.device = "CPU"
        else:
            scene.eevee.taa_render_samples = 16
        return engine
    raise RuntimeError("找不到可用的 EEVEE / Cycles 渲染引擎")


def main():
    cfg = load_config()
    out_dir = os.path.abspath(cfg["outDir"])
    char_path = os.path.abspath(cfg["character"])
    anim_path = os.path.abspath(cfg["animation"]) if cfg.get("animation") else ""
    cell = max(64, int(round(int(cfg.get("cell", 320)) / 8.0)) * 8)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    merged_channels = 0
    if anim_path and char_path.lower().endswith(".glb") and glb_merge.is_skinless_animation(anim_path):
        # 无蒙皮的动作 GLB 导入后不是骨架：按节点名把动画并入角色文件，改用角色自带动画渲染
        os.makedirs(out_dir, exist_ok=True)
        merged = os.path.join(out_dir, "character_with_action.glb")
        merged_channels = glb_merge.merge_animation(char_path, anim_path, merged)
        if merged_channels == 0:
            raise RuntimeError("动作文件的节点名与角色骨骼都不匹配：%s" % anim_path)
        char_path, anim_path = merged, ""
    char_objs, char_acts = import_model(char_path)
    dst = pick_armature(char_objs)
    # glTF 导入器会为骨骼显示生成 Icosphere 等形状物体，不参与取景
    shapes = {pb.custom_shape for pb in dst.pose.bones if pb.custom_shape} if dst else set()
    meshes = [o for o in char_objs if o.type == "MESH" and o not in shapes and not o.hide_render]
    for o in shapes:
        o.hide_render = True
    if dst is None or not meshes:
        raise RuntimeError("角色文件中没有找到骨架或网格：%s" % char_path)

    retarget = None
    if anim_path:
        anim_objs, anim_acts = import_model(anim_path)
        src = pick_armature(anim_objs)
        action = find_action(src, anim_acts)
        if src is None or action is None:
            raise RuntimeError("动作文件中没有找到骨架动画：%s" % anim_path)
        assign_action(src, action)
        for o in anim_objs:
            o.hide_render = True
        if dst.animation_data:
            dst.animation_data_clear()
        retarget = Retargeter(dst, src, bool(cfg.get("inPlace", True)))
    else:
        action = find_action(dst, char_acts)
        if action is None:
            raise RuntimeError("未指定动作文件，且角色文件自身不含动画")
        assign_action(dst, action)

    f0, f1 = (int(round(v)) for v in action.frame_range)
    count = max(1, int(cfg.get("frames", 12)))
    span = (f1 - f0) if cfg.get("loop", True) else max(1, f1 - f0) * count / max(1, count - 1)
    frames = sorted({min(f1, f0 + int(round(span * i / count))) for i in range(count)})
    scene.frame_start, scene.frame_end = f0, f1

    def pose_at(frame):
        scene.frame_set(frame)
        if retarget:
            retarget.apply()
        bpy.context.view_layer.update()

    # 机位：正交相机，方位角从角色正面起逆时针（俯视）旋转，俯角向下看
    az, el = math.radians(float(cfg.get("directionDeg", 0))), math.radians(float(cfg.get("elevationDeg", 20)))
    fwd = Quaternion((0.0, 0.0, 1.0), az) @ facing_dir(dst)
    view_dir = -(fwd * math.cos(el) + Vector((0.0, 0.0, math.sin(el))))  # 相机看向角色的方向
    look = view_dir.to_track_quat("-Z", "Y")
    right, up = look @ Vector((1.0, 0.0, 0.0)), look @ Vector((0.0, 1.0, 0.0))
    R, U, V = (np.array(v[:]) for v in (right, up, view_dir))

    lo, hi = np.full(3, np.inf), np.full(3, -np.inf)
    ground_z = np.inf
    for frame in frames:
        pose_at(frame)
        pts = world_verts(meshes)
        proj = np.stack([pts @ R, pts @ U, pts @ V], axis=1)
        lo, hi = np.minimum(lo, proj.min(axis=0)), np.maximum(hi, proj.max(axis=0))
        ground_z = min(ground_z, float(pts[:, 2].min()))
    margin = 1.0 + float(cfg.get("margin", 0.08))
    size = max(hi[0] - lo[0], hi[1] - lo[1]) * margin
    center = right * ((lo[0] + hi[0]) / 2) + up * ((lo[1] + hi[1]) / 2)
    distance = (hi[2] - lo[2]) + size * 4.0
    cam_loc = center + view_dir * (lo[2] - distance)  # 沿视线后退到所有顶点之前

    cam_data = bpy.data.cameras.new("BP_SpriteCam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = size
    cam_data.clip_start = 0.01
    cam_data.clip_end = distance * 2 + (hi[2] - lo[2])
    cam = bpy.data.objects.new("BP_SpriteCam", cam_data)
    scene.collection.objects.link(cam)
    cam.location = cam_loc
    cam.rotation_mode = "QUATERNION"
    cam.rotation_quaternion = look
    scene.camera = cam
    near, far = distance - 0.01, distance + (hi[2] - lo[2]) + 0.01

    r = scene.render
    r.resolution_x = r.resolution_y = cell
    r.resolution_percentage = 100
    r.film_transparent = True
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGBA"
    r.image_settings.color_depth = "8"
    scene.view_settings.view_transform = "Standard"
    try:
        scene.view_settings.look = "None"
    except TypeError:
        pass

    def setup_base():
        r.engine = "BLENDER_WORKBENCH"
        bpy.context.view_layer.material_override = None
        sh = scene.display.shading
        sh.light = "FLAT" if cfg.get("baseShading") == "flat" else "STUDIO"
        sh.color_type = "TEXTURE"
        for attr in ("show_shadow", "show_shadows", "show_object_outline"):
            if hasattr(sh, attr):
                setattr(sh, attr, False)
        return "BLENDER_WORKBENCH"

    engine_pref = str(cfg.get("engine", "auto")).lower()

    def setup_override(mat):
        def setup():
            engine = set_engine(scene, engine_pref)
            bpy.context.view_layer.material_override = mat
            return engine
        return setup

    passes = [
        ("base", setup_base),
        ("depth", setup_override(depth_material(near, far))),
        ("normal", setup_override(normal_material())),
    ]
    engines = {}
    for name, setup in passes:
        engines[name] = setup()
        for i, frame in enumerate(frames):
            pose_at(frame)
            r.filepath = os.path.join(out_dir, "passes", name, frame_name(i))
            bpy.ops.render.render(write_still=True)

    hips = bone_by_norm(dst, "hips")
    records = []
    for i, frame in enumerate(frames):
        pose_at(frame)

        def px(co):
            v = world_to_camera_view(scene, cam, co)
            return [round(v.x * cell, 2), round((1.0 - v.y) * cell, 2)]
        bones = {pb.name: px(dst.matrix_world @ pb.head) for pb in dst.pose.bones}
        anchor = None
        if hips:
            hw = dst.matrix_world @ dst.pose.bones[hips.name].head
            anchor = px(Vector((hw.x, hw.y, ground_z)))
        records.append({"index": i, "sourceFrame": frame, "anchor": anchor, "bones": bones})

    write_json(os.path.join(out_dir, "render-report.json"), {
        "count": len(frames),
        "cell": cell,
        "action": action.name,
        "frameRange": [f0, f1],
        "retargetedBones": len(retarget.pairs) if retarget else 0,
        "mergedAnimationChannels": merged_channels,
        "engines": engines,
        "camera": {"directionDeg": math.degrees(az), "elevationDeg": math.degrees(el), "orthoScale": size},
        "frames": records,
    })
    print("[OK] 已渲染 %d 帧 × 3 通道（%dpx）：%s" % (len(frames), cell, out_dir))


if __name__ == "__main__":
    main()
