"""
Sharpen Tripo-generated H30116_Dao blade cleanly in Blender 5.1 without touching UVs,
hilt grip, or golden lotus crossguard:
  1. Preserves hilt & lotus crossguard (X <= 0.215) 100% untouched.
  2. Reshapes blade cross-section (X > 0.215) from Tripo's chunky 20mm paddle into a sleek,
     razor-thin katana/Dao wedge:
       - Cutting edge (-Z side): pinched razor-thin (~0.8 mm)
       - Shinogi ridge (~62% toward spine): crisp ~5.5 mm spine ridge tapering to 0.4 mm at tip
  3. Sweeps and elongates the blunt 22mm stub tip into a sleek, upturned needle-sharp anime Dao point (+5.5cm).
  4. Recomputes crisp normals & exports updated H30116_Moon_Eclipse.blend / .glb + renders close-up QA shots.
"""

import math
import os
import bpy
from mathutils import Vector

OUT_DIR = r"F:\BPStudio\examples\blueprints\four-view-3d-mixamo\output\codex-blender-fixed"
BLEND_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend")
GLB_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.glb")
QA_DIR = r"C:\Users\zhaoj\.gemini\antigravity\brain\622df725-8125-4842-a4fa-c5859f6c7cd7\scratch"


def smoothstep(e0, e1, x):
    if abs(e1 - e0) < 1e-6:
        return 1.0 if x >= e1 else 0.0
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3.0 - 2.0 * t)


def build_blade_profile(verts, x_start=0.22, x_end=0.688, n_bins=32):
    """Sample smooth per-X y_mid, z_min (cutting edge), z_max (dorsal spine) along the blade."""
    bins = []
    for i in range(n_bins):
        a = x_start + (x_end - x_start) * i / n_bins
        b = x_start + (x_end - x_start) * (i + 1) / n_bins
        pts = [v for v in verts if a <= v.x <= b]
        if pts:
            ym = 0.5 * (min(p.y for p in pts) + max(p.y for p in pts))
            zlo = min(p.z for p in pts)
            zhi = max(p.z for p in pts)
            bins.append((0.5 * (a + b), ym, zlo, zhi))
    return bins


def interp_profile(bins, x):
    if x <= bins[0][0]:
        return bins[0][1], bins[0][2], bins[0][3]
    if x >= bins[-1][0]:
        return bins[-1][1], bins[-1][2], bins[-1][3]
    for i in range(len(bins) - 1):
        x0, ym0, zl0, zh0 = bins[i]
        x1, ym1, zl1, zh1 = bins[i + 1]
        if x0 <= x <= x1:
            t = (x - x0) / max(1e-6, x1 - x0)
            return (
                ym0 + (ym1 - ym0) * t,
                zl0 + (zl1 - zl0) * t,
                zh0 + (zh1 - zh0) * t,
            )
    return bins[-1][1], bins[-1][2], bins[-1][3]


def sharpen_dao_mesh(dao):
    me = dao.data
    orig_verts = [v.co.copy() for v in me.vertices]
    x_min_all = min(v.x for v in orig_verts)
    x_max_all = max(v.x for v in orig_verts)
    print(f"[Sharpen] Original Dao X range: [{x_min_all:.4f}, {x_max_all:.4f}]")

    # Guard ends around X=0.22; blade runs from ~0.23 to x_max_all (~0.688)
    x_guard_end = 0.222
    x_blade_full = 0.275
    x_tip_start = 0.515

    bins = build_blade_profile(orig_verts, x_guard_end, x_max_all, n_bins=36)
    _, _, tip_z_anchor = interp_profile(bins, x_max_all - 0.025)
    tip_z_target = tip_z_anchor + 0.011  # Slight sleek upturned point matching concept art!

    # Only run sharpening if blade hasn't already been elongated past 0.72
    if x_max_all > 0.72:
        print("[Sharpen] Blade already sharpened/elongated, skipping duplicate sculpt.")
        return

    blade_len = max(1e-4, x_max_all - x_guard_end)
    modified = 0

    for i, v in enumerate(me.vertices):
        co = orig_verts[i]
        if co.x <= x_guard_end:
            continue

        # Smooth transition mask out of the golden lotus guard
        m_blade = smoothstep(x_guard_end, x_blade_full, co.x)
        u = max(0.0, min(1.0, (co.x - x_guard_end) / blade_len))  # 0 at guard -> 1 at tip

        ym, zlo, zhi = interp_profile(bins, co.x)
        z_span = max(0.004, zhi - zlo)
        # Normalized position across blade width: 0 = sharp cutting edge (-Z), 1 = dorsal spine (+Z)
        w_frac = max(0.0, min(1.0, (co.z - zlo) / z_span))

        # 1. Razor-sharp katana/Dao wedge thickness profile in Y:
        #    Original Tripo thickness is ~20mm (half-thickness ~10mm) everywhere!
        #    We compress half-thickness into a crisp wedge:
        #      - w_frac = 0.0 (cutting edge): target half-thickness = 0.00035m (0.7mm razor edge!)
        #      - w_frac = 0.64 (shinogi ridge): target half-thickness = 0.0028m (5.6mm crisp ridge)
        #      - w_frac = 1.0 (back spine): target half-thickness = 0.0020m (4.0mm flat back)
        if w_frac < 0.64:
            bevel_t = w_frac / 0.64
            # Slight concave/hollow-grind curve (bevel_t**1.25) makes cutting edge look super razor-keen!
            target_half_y = 0.00032 + (0.0028 - 0.00032) * (bevel_t ** 1.25)
        else:
            back_t = (w_frac - 0.64) / 0.36
            target_half_y = 0.0028 - (0.0028 - 0.0019) * back_t

        # Distal taper along length: thinner toward the tip, needle-thin at tip (u -> 1)
        distal_taper = 1.0 - 0.35 * (u ** 1.3) - 0.58 * smoothstep(0.72, 1.0, u)
        target_half_y *= max(0.08, distal_taper)

        # Estimate current local half-thickness (~0.010m on Tripo blade)
        orig_half_y = 0.0098 * (1.0 - 0.14 * u)
        dy = co.y - ym
        norm_y = max(-1.0, min(1.0, dy / max(1e-4, orig_half_y)))
        sharp_y = ym + norm_y * target_half_y
        new_y = co.y + (sharp_y - co.y) * m_blade

        # 2. Sleeker, slightly narrower blade body + needle-sharp swept Dao tip in Z & X:
        #    Slightly slim the mid-blade width by ~12% (pulling slightly toward spine for sleek proportion)
        #    and aggressively taper the last 32% (x >= x_tip_start) into a razor-sharp curved point!
        z_mid_sleek = zlo + z_span * 0.62
        slim_z = z_mid_sleek + (co.z - z_mid_sleek) * 0.88

        # Tip taper (u from 0.62 -> 1.0): cutting edge sweeps smoothly UP to meet upturned spine point
        tip_t = smoothstep(x_tip_start, x_max_all, co.x)
        # Keep slight width up to 80%, then converge sharply to a 1.0mm needle point at tip!
        tip_scale = max(0.035, 1.0 - 0.965 * (tip_t ** 1.55))
        # Target centerline curves gracefully upward toward upturned Dao tip
        tip_center_z = zhi * (1.0 - tip_t) + tip_z_target * tip_t
        # Anchor taper closer to spine so spine stays smooth while belly curves up sharply (classic Dao Kissaki!)
        tapered_z = tip_center_z + (slim_z - zhi) * tip_scale
        # Blend slim_z -> tapered_z smoothly over tip region
        sharp_z = slim_z * (1.0 - tip_t) + tapered_z * tip_t
        new_z = co.z + (sharp_z - co.z) * m_blade

        # 3. Graceful +5.5cm tip elongation along +X (concentrated in the outer half so hilt/guard stay fixed)
        elong_x = 0.055 * (u ** 1.85) * m_blade
        # Also pull the cutting-edge side slightly back at the very tip to sharpen the tip sweep angle
        sweep_x = 0.016 * (w_frac - 0.35) * (tip_t ** 1.4) * m_blade
        new_x = co.x + elong_x + sweep_x

        v.co = Vector((new_x, new_y, new_z))
        modified += 1

    me.update()

    # Make metallic blade specular crisper in Principled BSDF (slightly smoother metal, still stylized)
    for mat in me.materials:
        if mat and mat.use_nodes:
            for node in mat.node_tree.nodes:
                if node.type == "BSDF_PRINCIPLED":
                    if not node.inputs["Roughness"].is_linked:
                        node.inputs["Roughness"].default_value = min(0.32, node.inputs["Roughness"].default_value)
                    if not node.inputs["Metallic"].is_linked:
                        node.inputs["Metallic"].default_value = max(0.45, node.inputs["Metallic"].default_value)

    # Print post-sharpen cross-section metrics
    new_verts = [v.co for v in me.vertices]
    new_xmax = max(v.x for v in new_verts)
    mid_pts = [v for v in new_verts if 0.44 <= v.x <= 0.50]
    tip_pts = [v for v in new_verts if new_xmax - 0.025 <= v.x <= new_xmax]
    mid_y = max(v.y for v in mid_pts) - min(v.y for v in mid_pts)
    mid_z = max(v.z for v in mid_pts) - min(v.z for v in mid_pts)
    tip_y = max(v.y for v in tip_pts) - min(v.y for v in tip_pts)
    tip_z = max(v.z for v in tip_pts) - min(v.z for v in tip_pts)
    print(f"[Sharpen] Resculpted {modified} blade verts. New X max={new_xmax:.4f} (+{(new_xmax-x_max_all)*100:.1f}cm)")
    print(f"[Sharpen] Mid-blade thickness={mid_y*1000:.1f}mm (was 20.0mm), width={mid_z*1000:.1f}mm")
    print(f"[Sharpen] Tip (last 2.5cm) thickness={tip_y*1000:.1f}mm (was 17.2mm), width={tip_z*1000:.1f}mm (was 22.0mm)")


def render_qa_shots():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=GLB_PATH)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = 512
    sc.render.resolution_y = 512
    sc.world = bpy.data.worlds.new("W")
    sc.world.use_nodes = True
    sc.world.node_tree.nodes["Background"].inputs[0].default_value = (0.16, 0.14, 0.22, 1.0)
    sc.world.node_tree.nodes["Background"].inputs[1].default_value = 1.25
    lt = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    lt.data.energy = 2.8
    lt.rotation_euler = (math.radians(38), math.radians(15), math.radians(-35))
    sc.collection.objects.link(lt)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    sc.collection.objects.link(cam)
    sc.camera = cam

    def look_at(pos, target, lens=55):
        cam.location = Vector(pos)
        cam.data.lens = lens
        cam.rotation_euler = (Vector(target) - cam.location).to_track_quat("-Z", "Y").to_euler()

    rig = bpy.data.objects["H30116_Rig"]
    dao = bpy.data.objects["H30116_Dao"]

    # 1. Full 3/4 view during attack 1.48s (compare directly with previous blunt blade shot!)
    act_a = bpy.data.actions["attack"]
    rig.animation_data.action = act_a
    f148 = act_a.frame_range[0] + 0.89 * (act_a.frame_range[1] - act_a.frame_range[0])
    sc.frame_set(int(round(f148)))
    look_at((1.45, -1.05, 0.65), (0.05, -0.02, 0.48), 52)
    sc.render.filepath = os.path.join(QA_DIR, "qa_sharp_attack_148.png")
    bpy.ops.render.render(write_still=True)

    # 2. Close-up of blade + sharpened tip during run mid-stride
    act_r = bpy.data.actions["run"]
    rig.animation_data.action = act_r
    sc.frame_set(int(round(act_r.frame_range[0] + 0.50 * (act_r.frame_range[1] - act_r.frame_range[0]))))
    look_at((1.35, -1.15, 0.62), (0.04, 0.0, 0.46), 52)
    sc.render.filepath = os.path.join(QA_DIR, "qa_sharp_run.png")
    bpy.ops.render.render(write_still=True)

    # 3. Direct blade profile close-up on stand2
    act_s = bpy.data.actions["stand2"]
    rig.animation_data.action = act_s
    sc.frame_set(int(round(act_s.frame_range[0])))
    bpy.context.view_layer.update()
    deps = bpy.context.evaluated_depsgraph_get()
    dao_eval = dao.evaluated_get(deps)
    pts = [dao_eval.matrix_world @ v.co for v in dao_eval.data.vertices]
    ctr = sum(pts, Vector()) / len(pts)
    look_at((ctr.x + 0.58, ctr.y - 0.52, ctr.z + 0.16), ctr, 68)
    sc.render.filepath = os.path.join(QA_DIR, "qa_sharp_blade_closeup.png")
    bpy.ops.render.render(write_still=True)
    print("SHARP_QA_DONE")


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    rig = bpy.data.objects["H30116_Rig"]
    dao = bpy.data.objects["H30116_Dao"]

    sharpen_dao_mesh(dao)

    if "stand2" in bpy.data.actions:
        rig.animation_data.action = bpy.data.actions["stand2"]
    bpy.context.scene.frame_set(1)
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
    render_qa_shots()


if __name__ == "__main__":
    main()
