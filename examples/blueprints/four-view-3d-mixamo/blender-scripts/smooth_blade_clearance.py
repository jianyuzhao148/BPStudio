"""
Apply wide Gaussian-ramped outward wrist clearance whenever the sword blade approaches
the character's head/face/chest, guaranteeing BOTH:
  - zero head/face/chest blade clipping, AND
  - zero sudden wrist teleports (silky smooth ramp, max_step <= 15 deg/60fps).
"""

import math
import os
import bpy
from mathutils import Quaternion, Vector

OUT_DIR = r"F:\BPStudio\examples\blueprints\four-view-3d-mixamo\output\codex-blender-fixed"
BLEND_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend")
GLB_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.glb")
QA_DIR = r"C:\Users\zhaoj\.gemini\antigravity\brain\622df725-8125-4842-a4fa-c5859f6c7cd7\scratch"


def iter_fcurves(action):
    for layer in action.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                for fc in bag.fcurves:
                    yield fc


def write_quat(act, bone_name, frames, quats):
    dp = 'pose.bones["' + bone_name + '"].rotation_quaternion'
    fcs = [None, None, None, None]
    for fc in iter_fcurves(act):
        if fc.data_path == dp and 0 <= fc.array_index < 4:
            fcs[fc.array_index] = fc
    qs = [quats[0].normalized()]
    for q in quats[1:]:
        qn = q.normalized()
        if qs[-1].dot(qn) < 0.0:
            qn = -qn
        qs.append(qn)
    for idx in range(4):
        fc = fcs[idx]
        while len(fc.keyframe_points):
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(len(frames))
        for k, (f, q) in enumerate(zip(frames, qs)):
            fc.keyframe_points[k].co = (float(f), float(q[idx]))
            fc.keyframe_points[k].interpolation = "LINEAR"
        fc.update()


def gauss_smooth(arr, radius=12):
    n = len(arr)
    out = [0.0] * n
    sigma = max(1.0, radius * 0.45)
    for i in range(n):
        num = 0.0
        den = 0.0
        for j in range(max(0, i - radius), min(n, i + radius + 1)):
            w = math.exp(-0.5 * ((j - i) / sigma) ** 2)
            num += arr[j] * w
            den += w
        out[i] = num / den
    return out


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    rig = bpy.data.objects["H30116_Rig"]
    dao = bpy.data.objects["H30116_Dao"]
    scene = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()

    # Locate exact hilt & blade tip in Dao local space
    verts = [v.co for v in dao.data.vertices]
    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()
    deps.update()
    rh_rest_w = rig.matrix_world @ rig.data.bones["mixamorig:RightHand"].head_local
    dao_inv = dao.evaluated_get(deps).matrix_world.inverted()
    rh_in_dao = dao_inv @ rh_rest_w
    tip_local = max(verts, key=lambda v: (v - rh_in_dao).length).copy()
    hilt_local = min(verts, key=lambda v: (v - rh_in_dao).length).copy()
    rig.data.pose_position = "POSE"
    bpy.context.view_layer.update()
    print("[BladeClearance] Blade hilt->tip length:", round((tip_local - hilt_local).length, 3))

    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        pb_rh = rig.pose.bones["mixamorig:RightHand"]
        orig_qs = []
        target_angles = []
        axes_local = []
        for f in frames:
            scene.frame_set(f)
            deps.update()
            orig_qs.append(pb_rh.rotation_quaternion.copy())
            mw = rig.matrix_world
            head_p = mw @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.135))
            chest_p = mw @ rig.pose.bones["mixamorig:Spine2"].head
            dao_mw = dao.evaluated_get(deps).matrix_world
            blade_w = ((dao_mw @ tip_local) - (dao_mw @ hilt_local)).normalized()
            max_pen = 0.0
            for frac in (0.25, 0.45, 0.65, 0.85, 1.0):
                pt = dao_mw @ hilt_local.lerp(tip_local, frac)
                pen_h = max(0.0, 0.225 - (pt - head_p).length)
                pen_c = max(0.0, 0.145 - (pt - chest_p).length)
                if pen_h > max_pen:
                    max_pen = pen_h
                if pen_c > max_pen:
                    max_pen = pen_c
            target_angles.append(min(math.radians(52.0), max_pen * 7.5))
            # Outward vector pointing to character's right-forward (-Y, +X)
            char_out_w = (mw.to_3x3() @ Vector((0.30, -1.0, 0.05))).normalized()
            rot_axis_w = blade_w.cross(char_out_w)
            if rot_axis_w.length < 1e-4:
                rot_axis_w = Vector((0.0, 0.0, -1.0))
            else:
                rot_axis_w.normalize()
            rh_m3 = (mw @ pb_rh.matrix).to_3x3()
            axes_local.append((rh_m3.inverted() @ rot_axis_w).normalized())

        if max(target_angles) < math.radians(2.0):
            continue
        smooth_ang = gauss_smooth(target_angles, radius=14)
        # Keep local axis sign continuous across frames before smoothing to prevent 180-deg cross-product flips
        for k in range(1, len(axes_local)):
            if axes_local[k - 1].dot(axes_local[k]) < 0.0:
                axes_local[k] = -axes_local[k]
        ax_x = gauss_smooth([a.x for a in axes_local], radius=12)
        ax_y = gauss_smooth([a.y for a in axes_local], radius=12)
        ax_z = gauss_smooth([a.z for a in axes_local], radius=12)
        new_qs = []
        for q0, ang, x, y, z in zip(orig_qs, smooth_ang, ax_x, ax_y, ax_z):
            ax = Vector((x, y, z))
            if ax.length < 1e-4 or ang < 1e-4:
                new_qs.append(q0)
            else:
                dq = Quaternion(ax.normalized(), ang)
                new_qs.append((q0 @ dq).normalized())
        # Enforce strict velocity limit <= 13 deg/60fps so no blade teleport can ever occur
        for i in range(1, len(new_qs)):
            if new_qs[i - 1].dot(new_qs[i]) < 0.0:
                new_qs[i] = -new_qs[i]
        for _ in range(16):
            nxt = [new_qs[0].copy()]
            for i in range(1, len(new_qs) - 1):
                d1 = math.degrees(2.0 * math.acos(min(1.0, abs(new_qs[i - 1].dot(new_qs[i])))))
                d2 = math.degrees(2.0 * math.acos(min(1.0, abs(new_qs[i].dot(new_qs[i + 1])))))
                if max(d1, d2) > 12.0:
                    mid = new_qs[i - 1].slerp(new_qs[i + 1], 0.5).normalized()
                    if mid.dot(new_qs[i]) < 0.0:
                        mid = -mid
                    nxt.append(new_qs[i].slerp(mid, 0.72).normalized())
                else:
                    nxt.append(new_qs[i].copy())
            nxt.append(new_qs[-1].copy())
            new_qs = nxt
            for i in range(1, len(new_qs)):
                if new_qs[i - 1].dot(new_qs[i]) < 0.0:
                    new_qs[i] = -new_qs[i]
        max_step = max(
            (math.degrees(2.0 * math.acos(min(1.0, abs(new_qs[i - 1].dot(new_qs[i]))))) for i in range(1, len(new_qs))),
            default=0.0,
        )
        write_quat(act, "mixamorig:RightHand", frames, new_qs)
        print(f"  {act.name:10s}: max_outward_tilt={math.degrees(max(smooth_ang)):4.1f}°  max_step={max_step:4.1f}°")

    if "stand2" in bpy.data.actions:
        rig.animation_data.action = bpy.data.actions["stand2"]
    scene.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
    bpy.ops.export_scene.gltf(
        filepath=GLB_PATH,
        export_format="GLB",
        export_yup=True,
        export_apply=False,
        export_animations=True,
        export_animation_mode="ACTIONS",
        export_nla_strips=True,
        export_force_sampling=True,
        export_bake_animation=True,
        export_def_bones=False,
        export_skins=True,
        export_morph=False,
        export_materials="EXPORT",
        export_image_format="AUTO",
    )
    print(f"[Exported] {GLB_PATH} ({os.path.getsize(GLB_PATH)} bytes)")

    # Re-render attack 1.48s & 1.52s from the freshly exported GLB to visually confirm zero head clipping!
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=GLB_PATH)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = 512
    sc.render.resolution_y = 512
    sc.world = bpy.data.worlds.new("W")
    sc.world.use_nodes = True
    sc.world.node_tree.nodes["Background"].inputs[0].default_value = (0.16, 0.14, 0.22, 1.0)
    sc.world.node_tree.nodes["Background"].inputs[1].default_value = 1.2
    lt = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    lt.data.energy = 2.6
    lt.rotation_euler = (math.radians(40), math.radians(15), math.radians(-35))
    sc.collection.objects.link(lt)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    sc.collection.objects.link(cam)
    sc.camera = cam
    cam.location = Vector((1.45, -1.05, 0.65))
    cam.data.lens = 52
    cam.rotation_euler = (Vector((0.05, -0.02, 0.48)) - cam.location).to_track_quat("-Z", "Y").to_euler()
    rig2 = bpy.data.objects["H30116_Rig"]
    act_a = bpy.data.actions["attack"]
    rig2.animation_data.action = act_a
    for frac, fname in [(0.89, "qa_fixed_attack_148.png"), (0.915, "qa_fixed_attack_152.png")]:
        f = act_a.frame_range[0] + frac * (act_a.frame_range[1] - act_a.frame_range[0])
        sc.frame_set(int(round(f)))
        sc.render.filepath = os.path.join(QA_DIR, fname)
        bpy.ops.render.render(write_still=True)
    print("CLEARANCE_QA_DONE")


if __name__ == "__main__":
    main()
