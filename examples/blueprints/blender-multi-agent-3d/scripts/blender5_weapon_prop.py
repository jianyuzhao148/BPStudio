"""Deterministic headless Blender 5.x universal weapon prop builder & normalizer.

Supports two modes:
  1. Reuse/normalize an existing weapon file (GLB/GLTF/FBX/BLEND):
     - Aligns longest bounding axis to Blender +Z (exported as glTF/Godot +Y)
     - Uniformly scales to requested `lengthM`
     - Centers XY and moves `grip` to origin (0, 0, 0)
     - Preserves existing standard socket empties or synthesizes missing ones
  2. Procedural stylized PBR weapon generation via bmesh (zero external GPU/network):
     - Archetypes: one_hand_sword, two_hand_sword, katana, spear, axe, staff, dagger, hammer, shield
     - Exports 4 standard Empty sockets parented under `WeaponRoot`:
       `grip`, `grip_offhand`, `weapon_base`, `weapon_tip`

Usage:
    blender --background --factory-startup --python-exit-code 1 \
      --python scripts/blender5_weapon_prop.py -- --config <weapon-config.json>
"""

import argparse
import json
import math
import os
import sys

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector


WEAPON_ALIASES = {
    "sword": "one_hand_sword",
    "longsword": "one_hand_sword",
    "shortsword": "one_hand_sword",
    "jian": "one_hand_sword",
    "greatsword": "two_hand_sword",
    "claymore": "two_hand_sword",
    "broadsword": "two_hand_sword",
    "odachi": "two_hand_sword",
    "blade": "katana",
    "saber": "katana",
    "sabre": "katana",
    "dao": "katana",
    "tachi": "katana",
    "lance": "spear",
    "halberd": "spear",
    "polearm": "spear",
    "naginata": "spear",
    "pike": "spear",
    "glaive": "spear",
    "battleaxe": "axe",
    "greataxe": "axe",
    "hatchet": "axe",
    "wand": "staff",
    "rod": "staff",
    "scepter": "staff",
    "crosier": "staff",
    "knife": "dagger",
    "dirk": "dagger",
    "kunai": "dagger",
    "warhammer": "hammer",
    "mace": "hammer",
    "maul": "hammer",
    "club": "hammer",
    "buckler": "shield",
    "kite_shield": "shield",
}

DEFAULT_LENGTHS = {
    "one_hand_sword": 1.05,
    "two_hand_sword": 1.48,
    "katana": 1.12,
    "spear": 2.10,
    "axe": 0.98,
    "staff": 1.85,
    "dagger": 0.42,
    "hammer": 1.25,
    "shield": 0.85,
}

DEFAULT_GRIP_RATIO = {
    "one_hand_sword": 0.19,
    "two_hand_sword": 0.21,
    "katana": 0.20,
    "spear": 0.38,
    "axe": 0.30,
    "staff": 0.40,
    "dagger": 0.28,
    "hammer": 0.28,
    "shield": 0.50,
}

REQUIRED_SOCKETS = ("grip", "grip_offhand", "weapon_base", "weapon_tip")


def parse_args():
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    parser = argparse.ArgumentParser(description="Blender 5.x weapon prop builder & normalizer")
    parser.add_argument("--config", required=True, help="Path to weapon config JSON")
    return parser.parse_args(argv)


def normalize_weapon_type(raw):
    key = str(raw or "one_hand_sword").strip().lower().replace("-", "_").replace(" ", "_")
    key = WEAPON_ALIASES.get(key, key)
    return key if key in DEFAULT_LENGTHS else "one_hand_sword"


def hex_to_rgba(hex_str, fallback=(0.22, 0.85, 1.0, 1.0)):
    s = str(hex_str or "").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        return fallback
    try:
        r = int(s[0:2], 16) / 255.0
        g = int(s[2:4], 16) / 255.0
        b = int(s[4:6], 16) / 255.0
        return (r, g, b, 1.0)
    except ValueError:
        return fallback


def make_pbr_mat(name, base_rgba, metallic=0.0, roughness=0.5, emission_rgba=None, emission_strength=0.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = base_rgba
    bsdf.inputs["Metallic"].default_value = float(metallic)
    bsdf.inputs["Roughness"].default_value = float(roughness)
    if emission_rgba is not None and emission_strength > 0.0:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = emission_rgba
        elif "Emission" in bsdf.inputs:
            bsdf.inputs["Emission"].default_value = emission_rgba
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = float(emission_strength)
    return mat


def create_empty(name, location, parent=None):
    obj = bpy.data.objects.new(name, None)
    obj.empty_display_type = "ARROWS"
    obj.empty_display_size = 0.08
    obj.location = Vector(location)
    bpy.context.scene.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def add_mesh_obj(name, bm, mat, parent=None):
    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    if mat is not None:
        obj.data.materials.append(mat)
    bpy.context.scene.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def loft_rings(bm, rings, cap_bottom=True, cap_top=True):
    """Connect sequential 2D/3D closed vertex loops into quads with optional end caps."""
    vert_rings = []
    for ring in rings:
        vert_rings.append([bm.verts.new(Vector(pt)) for pt in ring])
    for r0, r1 in zip(vert_rings[:-1], vert_rings[1:]):
        n = len(r0)
        for i in range(n):
            j = (i + 1) % n
            try:
                bm.faces.new((r0[i], r0[j], r1[j], r1[i]))
            except ValueError:
                pass
    if cap_bottom and len(vert_rings[0]) >= 3:
        try:
            bm.faces.new(list(reversed(vert_rings[0])))
        except ValueError:
            pass
    if cap_top and len(vert_rings[-1]) >= 3:
        try:
            bm.faces.new(vert_rings[-1])
        except ValueError:
            pass
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return vert_rings


def make_diamond_ring(z, half_thickness_x, front_y, back_y, center_y=0.0):
    """Diamond blade cross-section; cutting edge faces -Y in Blender (+Z in glTF/Godot)."""
    return [
        (0.0, center_y - front_y, z),
        (half_thickness_x, center_y, z),
        (0.0, center_y + back_y, z),
        (-half_thickness_x, center_y, z),
    ]


def make_cyl_ring(z, rx, ry, segs=10, center_y=0.0):
    pts = []
    for i in range(segs):
        a = (2.0 * math.pi * i) / segs
        pts.append((math.cos(a) * rx, center_y + math.sin(a) * ry, z))
    return pts


def make_box_bm(size_x, size_y, size_z, center=(0.0, 0.0, 0.0), rot_deg=(0.0, 0.0, 0.0), bevel_w=0.0):
    bm = bmesh.new()
    mat = (
        Matrix.Translation(Vector(center))
        @ Euler(tuple(math.radians(a) for a in rot_deg), "XYZ").to_matrix().to_4x4()
        @ Matrix.Diagonal((size_x, size_y, size_z, 1.0))
    )
    bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    if bevel_w > 0.0:
        bmesh.ops.bevel(bm, geom=bm.edges[:], offset=bevel_w, segments=1, affect="EDGES", clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def make_cylinder_bm(radius1, radius2, depth, segs=12, center=(0.0, 0.0, 0.0), rot_deg=(0.0, 0.0, 0.0)):
    bm = bmesh.new()
    mat = (
        Matrix.Translation(Vector(center))
        @ Euler(tuple(math.radians(a) for a in rot_deg), "XYZ").to_matrix().to_4x4()
    )
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=radius1,
        radius2=radius2,
        depth=depth,
        matrix=mat,
    )
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def build_procedural_weapon(wtype, length_m, mats):
    root = create_empty("WeaponRoot", (0.0, 0.0, 0.0))
    blade_mat, grip_mat, guard_mat, accent_mat = mats["blade"], mats["grip"], mats["guard"], mats["accent"]
    s = float(length_m) / DEFAULT_LENGTHS[wtype]

    if wtype in ("one_hand_sword", "two_hand_sword", "dagger"):
        grip_len = {"dagger": 0.105, "one_hand_sword": 0.17, "two_hand_sword": 0.28}[wtype] * s
        pommel_len = {"dagger": 0.025, "one_hand_sword": 0.04, "two_hand_sword": 0.055}[wtype] * s
        guard_z = grip_len * 0.48
        z_base = guard_z - grip_len - pommel_len
        z_tip = z_base + length_m
        blade_len = z_tip - (guard_z + 0.025 * s)
        bw = {"dagger": 0.022, "one_hand_sword": 0.036, "two_hand_sword": 0.052}[wtype] * s
        bt = {"dagger": 0.008, "one_hand_sword": 0.012, "two_hand_sword": 0.018}[wtype] * s

        # Grip (slightly oval for natural hand feel)
        bm_g = bmesh.new()
        loft_rings(bm_g, [
            make_cyl_ring(guard_z - grip_len, 0.013 * s, 0.017 * s, segs=10),
            make_cyl_ring(guard_z - grip_len * 0.5, 0.015 * s, 0.019 * s, segs=10),
            make_cyl_ring(guard_z, 0.014 * s, 0.018 * s, segs=10),
        ])
        add_mesh_obj("Weapon_Grip", bm_g, grip_mat, root)

        # Pommel
        add_mesh_obj(
            "Weapon_Pommel",
            make_cylinder_bm(0.012 * s, 0.022 * s, pommel_len, segs=8, center=(0.0, 0.0, guard_z - grip_len - pommel_len * 0.5)),
            guard_mat,
            root,
        )

        # Crossguard (flared along Y = blade plane)
        gw = {"dagger": 0.09, "one_hand_sword": 0.21, "two_hand_sword": 0.31}[wtype] * s
        add_mesh_obj(
            "Weapon_Guard",
            make_box_bm(bt * 2.8, gw, 0.028 * s, center=(0.0, 0.0, guard_z + 0.012 * s), bevel_w=0.004 * s),
            guard_mat,
            root,
        )
        # Accent gem on guard
        add_mesh_obj(
            "Weapon_AccentCore",
            make_cylinder_bm(0.002 * s, 0.015 * s, 0.032 * s, segs=6, center=(0.0, 0.0, guard_z + 0.016 * s), rot_deg=(0.0, 90.0, 0.0)),
            accent_mat,
            root,
        )

        # Tapered double-edge diamond blade
        bm_b = bmesh.new()
        zb0 = guard_z + 0.024 * s
        loft_rings(bm_b, [
            make_diamond_ring(zb0, bt, bw, bw),
            make_diamond_ring(zb0 + blade_len * 0.55, bt * 0.85, bw * 0.88, bw * 0.88),
            make_diamond_ring(zb0 + blade_len * 0.82, bt * 0.62, bw * 0.68, bw * 0.68),
            make_diamond_ring(z_tip, 0.001, 0.0015, 0.0015),
        ])
        add_mesh_obj("Weapon_Blade", bm_b, blade_mat, root)

        # Glowing fuller rune strip along center of blade
        add_mesh_obj(
            "Weapon_FullerAccent",
            make_box_bm(bt * 1.15, bw * 0.24, blade_len * 0.52, center=(0.0, 0.0, zb0 + blade_len * 0.30)),
            accent_mat,
            root,
        )

        offhand_z = max(z_base + pommel_len * 0.8, -{"dagger": 0.05, "one_hand_sword": 0.10, "two_hand_sword": 0.16}[wtype] * s)
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.0, offhand_z),
            "weapon_base": (0.0, 0.0, z_base),
            "weapon_tip": (0.0, 0.0, z_tip),
        }

    elif wtype == "katana":
        grip_len = 0.25 * s
        guard_z = 0.10 * s
        z_base = guard_z - grip_len
        z_tip = z_base + length_m
        blade_len = z_tip - (guard_z + 0.012 * s)

        bm_g = bmesh.new()
        loft_rings(bm_g, [
            make_cyl_ring(z_base, 0.012 * s, 0.017 * s, segs=10, center_y=0.004 * s),
            make_cyl_ring(guard_z, 0.012 * s, 0.018 * s, segs=10, center_y=0.0),
        ])
        add_mesh_obj("Weapon_Grip", bm_g, grip_mat, root)

        # Tsuba disc guard
        add_mesh_obj(
            "Weapon_Tsuba",
            make_cylinder_bm(0.044 * s, 0.044 * s, 0.010 * s, segs=14, center=(0.0, 0.0, guard_z + 0.005 * s)),
            guard_mat,
            root,
        )
        # Habaki collar
        add_mesh_obj(
            "Weapon_Habaki",
            make_box_bm(0.018 * s, 0.036 * s, 0.028 * s, center=(0.0, 0.0, guard_z + 0.024 * s), bevel_w=0.002 * s),
            accent_mat,
            root,
        )
        # Gently curved single-edged blade (edge toward -Y, spine toward +Y)
        bm_b = bmesh.new()
        rings = []
        zb0 = guard_z + 0.034 * s
        steps = 8
        for i in range(steps + 1):
            u = i / float(steps)
            z = zb0 + blade_len * u
            curve_y = 0.042 * s * (u * u)
            if u < 0.88:
                front_y = 0.020 * s * (1.0 - 0.18 * u)
                back_y = 0.012 * s * (1.0 - 0.12 * u)
                hx = 0.006 * s * (1.0 - 0.30 * u)
            else:
                k = (u - 0.88) / 0.12
                front_y = max(0.001, 0.017 * s * (1.0 - k))
                back_y = max(0.001, 0.010 * s * (1.0 - k))
                hx = max(0.0008, 0.004 * s * (1.0 - k))
            rings.append(make_diamond_ring(z, hx, front_y, back_y, center_y=curve_y))
        loft_rings(bm_b, rings)
        add_mesh_obj("Weapon_Blade", bm_b, blade_mat, root)

        tip_curve_y = 0.042 * s
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.002 * s, -0.135 * s),
            "weapon_base": (0.0, 0.004 * s, z_base),
            "weapon_tip": (0.0, tip_curve_y, z_tip),
        }

    elif wtype == "spear":
        z_base = -0.80 * s
        z_tip = z_base + length_m
        head_len = 0.42 * s
        shaft_top = z_tip - head_len

        add_mesh_obj(
            "Weapon_Shaft",
            make_cylinder_bm(0.016 * s, 0.017 * s, shaft_top - z_base, segs=12, center=(0.0, 0.0, (z_base + shaft_top) * 0.5)),
            grip_mat,
            root,
        )
        add_mesh_obj(
            "Weapon_ButtCap",
            make_cylinder_bm(0.003 * s, 0.019 * s, 0.09 * s, segs=10, center=(0.0, 0.0, z_base + 0.045 * s)),
            guard_mat,
            root,
        )
        add_mesh_obj(
            "Weapon_Collar",
            make_cylinder_bm(0.024 * s, 0.020 * s, 0.075 * s, segs=12, center=(0.0, 0.0, shaft_top + 0.025 * s)),
            guard_mat,
            root,
        )
        # Glowing tassel ring at collar
        add_mesh_obj(
            "Weapon_TasselAccent",
            make_cylinder_bm(0.042 * s, 0.022 * s, 0.08 * s, segs=10, center=(0.0, 0.0, shaft_top - 0.02 * s)),
            accent_mat,
            root,
        )
        # Leaf-shaped spearhead
        bm_h = bmesh.new()
        loft_rings(bm_h, [
            make_diamond_ring(shaft_top + 0.05 * s, 0.012 * s, 0.024 * s, 0.024 * s),
            make_diamond_ring(shaft_top + 0.14 * s, 0.015 * s, 0.058 * s, 0.058 * s),
            make_diamond_ring(shaft_top + 0.28 * s, 0.010 * s, 0.036 * s, 0.036 * s),
            make_diamond_ring(z_tip, 0.001, 0.0015, 0.0015),
        ])
        add_mesh_obj("Weapon_SpearHead", bm_h, blade_mat, root)
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.0, -0.46 * s),
            "weapon_base": (0.0, 0.0, z_base),
            "weapon_tip": (0.0, 0.0, z_tip),
        }

    elif wtype == "staff":
        z_base = -0.74 * s
        z_tip = z_base + length_m
        head_z = z_tip - 0.26 * s
        add_mesh_obj(
            "Weapon_Shaft",
            make_cylinder_bm(0.017 * s, 0.022 * s, head_z - z_base, segs=12, center=(0.0, 0.0, (z_base + head_z) * 0.5)),
            grip_mat,
            root,
        )
        add_mesh_obj(
            "Weapon_CrownBase",
            make_cylinder_bm(0.028 * s, 0.048 * s, 0.08 * s, segs=8, center=(0.0, 0.0, head_z + 0.02 * s)),
            guard_mat,
            root,
        )
        # Dual crescent prongs framing the core orb
        for sign in (-1.0, 1.0):
            add_mesh_obj(
                f"Weapon_Prong_{'L' if sign < 0 else 'R'}",
                make_box_bm(0.020 * s, 0.028 * s, 0.22 * s, center=(0.0, sign * 0.078 * s, head_z + 0.14 * s), rot_deg=(sign * -18.0, 0.0, 0.0), bevel_w=0.004 * s),
                guard_mat,
                root,
            )
        # Glowing diamond arcane core
        bm_c = bmesh.new()
        bmesh.ops.create_icosphere(bm_c, subdivisions=2, radius=0.058 * s, matrix=Matrix.Translation((0.0, 0.0, head_z + 0.15 * s)) @ Matrix.Diagonal((0.85, 0.85, 1.35, 1.0)))
        add_mesh_obj("Weapon_ArcaneCore", bm_c, accent_mat, root)
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.0, -0.42 * s),
            "weapon_base": (0.0, 0.0, z_base),
            "weapon_tip": (0.0, 0.0, z_tip),
        }

    elif wtype == "axe":
        z_base = -0.30 * s
        z_tip = z_base + length_m
        head_z = z_tip - 0.18 * s
        add_mesh_obj(
            "Weapon_Shaft",
            make_cylinder_bm(0.017 * s, 0.020 * s, z_tip - 0.08 * s - z_base, segs=12, center=(0.0, 0.0, (z_base + z_tip - 0.08 * s) * 0.5)),
            grip_mat,
            root,
        )
        add_mesh_obj("Weapon_Socket", make_box_bm(0.055 * s, 0.068 * s, 0.14 * s, center=(0.0, 0.0, head_z), bevel_w=0.006 * s), guard_mat, root)
        # Main axe blade facing -Y
        bm_a = bmesh.new()
        loft_rings(bm_a, [
            [(-0.020 * s, -0.02 * s, head_z - 0.06 * s), (0.020 * s, -0.02 * s, head_z - 0.06 * s), (0.020 * s, -0.02 * s, head_z + 0.06 * s), (-0.020 * s, -0.02 * s, head_z + 0.06 * s)],
            [(-0.003 * s, -0.22 * s, head_z - 0.15 * s), (0.003 * s, -0.22 * s, head_z - 0.15 * s), (0.003 * s, -0.22 * s, head_z + 0.15 * s), (-0.003 * s, -0.22 * s, head_z + 0.15 * s)],
        ])
        add_mesh_obj("Weapon_AxeBlade", bm_a, blade_mat, root)
        # Back spike
        add_mesh_obj("Weapon_BackSpike", make_cylinder_bm(0.024 * s, 0.003 * s, 0.13 * s, segs=6, center=(0.0, 0.095 * s, head_z), rot_deg=(-90.0, 0.0, 0.0)), blade_mat, root)
        # Top spike
        add_mesh_obj("Weapon_TopSpike", make_cylinder_bm(0.022 * s, 0.003 * s, 0.11 * s, segs=6, center=(0.0, 0.0, z_tip - 0.055 * s)), accent_mat, root)
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.0, -0.22 * s),
            "weapon_base": (0.0, 0.0, z_base),
            "weapon_tip": (0.0, -0.10 * s, z_tip),
        }

    elif wtype == "hammer":
        z_base = -0.35 * s
        z_tip = z_base + length_m
        head_z = z_tip - 0.16 * s
        add_mesh_obj(
            "Weapon_Shaft",
            make_cylinder_bm(0.019 * s, 0.022 * s, z_tip - z_base - 0.06 * s, segs=12, center=(0.0, 0.0, (z_base + z_tip - 0.06 * s) * 0.5)),
            grip_mat,
            root,
        )
        add_mesh_obj("Weapon_HammerHead", make_box_bm(0.18 * s, 0.36 * s, 0.20 * s, center=(0.0, 0.0, head_z), bevel_w=0.018 * s), blade_mat, root)
        add_mesh_obj("Weapon_HammerBand", make_box_bm(0.195 * s, 0.09 * s, 0.215 * s, center=(0.0, 0.0, head_z), bevel_w=0.008 * s), guard_mat, root)
        add_mesh_obj("Weapon_HammerRune", make_box_bm(0.202 * s, 0.03 * s, 0.12 * s, center=(0.0, 0.0, head_z)), accent_mat, root)
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.0, -0.26 * s),
            "weapon_base": (0.0, 0.0, z_base),
            "weapon_tip": (0.0, 0.0, z_tip),
        }

    else:  # shield
        half_h = length_m * 0.5
        bm_s = bmesh.new()
        loft_rings(bm_s, [
            [(-0.02 * s, -0.04 * s, -half_h), (0.02 * s, -0.04 * s, -half_h), (0.02 * s, 0.04 * s, -half_h), (-0.02 * s, 0.04 * s, -half_h)],
            [(-0.26 * s, -0.08 * s, 0.08 * s), (0.26 * s, -0.08 * s, 0.08 * s), (0.26 * s, 0.02 * s, 0.08 * s), (-0.26 * s, 0.02 * s, 0.08 * s)],
            [(-0.24 * s, -0.06 * s, half_h * 0.86), (0.24 * s, -0.06 * s, half_h * 0.86), (0.24 * s, 0.02 * s, half_h * 0.86), (-0.24 * s, 0.02 * s, half_h * 0.86)],
            [(-0.08 * s, -0.04 * s, half_h), (0.08 * s, -0.04 * s, half_h), (0.08 * s, 0.02 * s, half_h), (-0.08 * s, 0.02 * s, half_h)],
        ])
        add_mesh_obj("Weapon_ShieldBody", bm_s, blade_mat, root)
        add_mesh_obj("Weapon_ShieldBoss", make_cylinder_bm(0.08 * s, 0.03 * s, 0.06 * s, segs=12, center=(0.0, -0.09 * s, 0.05 * s), rot_deg=(90.0, 0.0, 0.0)), accent_mat, root)
        add_mesh_obj("Weapon_ShieldHandle", make_cylinder_bm(0.015 * s, 0.015 * s, 0.16 * s, segs=10, center=(0.0, 0.05 * s, 0.0)), grip_mat, root)
        sockets = {
            "grip": (0.0, 0.0, 0.0),
            "grip_offhand": (0.0, 0.0, 0.0),
            "weapon_base": (0.0, 0.0, -half_h),
            "weapon_tip": (0.0, 0.0, half_h),
        }

    for sname in REQUIRED_SOCKETS:
        create_empty(sname, sockets[sname], root)
    return root, sockets


def world_mesh_bounds(meshes):
    min_v = Vector((1e9, 1e9, 1e9))
    max_v = Vector((-1e9, -1e9, -1e9))
    bpy.context.view_layer.update()
    for obj in meshes:
        for corner in obj.bound_box:
            pt = obj.matrix_world @ Vector(corner)
            min_v.x, min_v.y, min_v.z = min(min_v.x, pt.x), min(min_v.y, pt.y), min(min_v.z, pt.z)
            max_v.x, max_v.y, max_v.z = max(max_v.x, pt.x), max(max_v.y, pt.y), max(max_v.z, pt.z)
    if min_v.x > max_v.x:
        return Vector((0, 0, 0)), Vector((0, 0, 1))
    return min_v, max_v


def normalize_existing_weapon(src_path, wtype, target_len):
    ext = os.path.splitext(src_path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=src_path)
    elif ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=src_path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=src_path)
    else:
        raise ValueError(f"Unsupported weapon model format: {src_path}")

    existing_objs = list(bpy.context.scene.objects)
    top_level = [o for o in existing_objs if o.parent is None and o.type in ("MESH", "EMPTY", "ARMATURE")]
    meshes = [o for o in existing_objs if o.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh geometry found in existing weapon: {src_path}")

    root = create_empty("WeaponRoot", (0.0, 0.0, 0.0))
    for o in top_level:
        o.parent = root
    bpy.context.view_layer.update()

    # Check if an existing socket empty is already present (preserve author-defined sockets!)
    existing_by_low = {o.name.strip().lower(): o for o in existing_objs}
    min_v, max_v = world_mesh_bounds(meshes)
    size = max_v - min_v
    if size.x >= size.y and size.x >= size.z:
        root.rotation_euler = Euler((0.0, math.radians(-90.0), 0.0), "XYZ")
    elif size.y >= size.x and size.y >= size.z:
        root.rotation_euler = Euler((math.radians(90.0), 0.0, 0.0), "XYZ")
    bpy.context.view_layer.update()

    min_v, max_v = world_mesh_bounds(meshes)
    cur_len = max(1e-4, max_v.z - min_v.z)
    if target_len > 0.0:
        scale_f = float(target_len) / cur_len
        root.scale = (scale_f, scale_f, scale_f)
        bpy.context.view_layer.update()

    min_v, max_v = world_mesh_bounds(meshes)
    grip_obj = existing_by_low.get("grip")
    if grip_obj is not None:
        grip_w = grip_obj.matrix_world.translation.copy()
        root.location -= grip_w
    else:
        ratio = DEFAULT_GRIP_RATIO.get(wtype, 0.22)
        cx = (min_v.x + max_v.x) * 0.5
        cy = (min_v.y + max_v.y) * 0.5
        gz = min_v.z + (max_v.z - min_v.z) * ratio
        root.location -= Vector((cx, cy, gz))
    bpy.context.view_layer.update()

    min_v, max_v = world_mesh_bounds(meshes)
    final_len = max(0.05, max_v.z - min_v.z)
    defaults = {
        "grip": (0.0, 0.0, 0.0),
        "grip_offhand": (0.0, 0.0, max(min_v.z + 0.02, -final_len * 0.14)),
        "weapon_base": (0.0, 0.0, min_v.z),
        "weapon_tip": (0.0, 0.0, max_v.z),
    }
    sockets = {}
    for sname in REQUIRED_SOCKETS:
        found = existing_by_low.get(sname)
        if found is not None:
            found.name = sname
            wp = found.matrix_world.translation.copy()
            sockets[sname] = (round(wp.x, 4), round(wp.y, 4), round(wp.z, 4))
        else:
            pos = defaults[sname]
            # Place in world coordinates by parenting under root with inverse transform
            emp = bpy.data.objects.new(sname, None)
            emp.empty_display_type = "ARROWS"
            emp.empty_display_size = 0.08
            bpy.context.scene.collection.objects.link(emp)
            emp.matrix_world = Matrix.Translation(Vector(pos))
            emp.parent = root
            emp.matrix_parent_inverse = root.matrix_world.inverted()
            sockets[sname] = (round(pos[0], 4), round(pos[1], 4), round(pos[2], 4))
    return root, sockets


def normalize_body_proportion(raw):
    s = str(raw or "auto").strip().lower().replace("-", "_").replace(" ", "_")
    if s in ("chibi", "sd", "q", "q版", "2.5", "2_5", "2.5_head", "2_5_head", "2.5头身", "2头身", "3头身", "super_deformed"):
        return "chibi"
    if s in ("adult", "realistic", "anime", "standard", "tall", "normal"):
        return "adult"
    return "auto"


def resolve_default_weapon_length(wtype, char_height_m=None, body_prop="auto"):
    base = DEFAULT_LENGTHS[wtype]
    bp = normalize_body_proportion(body_prop)
    if char_height_m is not None and float(char_height_m) > 0.1:
        h_scale = max(0.25, min(2.0, float(char_height_m) / 1.70))
        # Give chibi weapons a modest readability boost while keeping them clearly smaller than adult length
        if bp == "chibi":
            h_scale = min(0.88, h_scale * 1.12)
        return round(max(0.18, base * h_scale), 3), True
    if bp == "chibi":
        return round(max(0.18, base * 0.65), 3), True
    return base, False


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    bpy.ops.wm.read_factory_settings(use_empty=True)

    wtype = normalize_weapon_type(cfg.get("weaponType") or "one_hand_sword")
    body_prop = normalize_body_proportion(cfg.get("bodyProportion") or "auto")
    raw_ch = cfg.get("characterHeightM")
    char_height_m = float(raw_ch) if (raw_ch is not None and float(raw_ch) > 0.1) else None
    raw_len = cfg.get("lengthM")
    if raw_len is not None and float(raw_len) > 0.05:
        length_m = float(raw_len)
        length_auto_scaled = False
    else:
        length_m, length_auto_scaled = resolve_default_weapon_length(wtype, char_height_m=char_height_m, body_prop=body_prop)
    existing_path = str(cfg.get("existingWeaponPath") or "").strip()

    if existing_path and os.path.exists(existing_path):
        mode = "normalized_existing"
        _root, sockets = normalize_existing_weapon(existing_path, wtype, length_m)
    else:
        mode = "procedural_generated"
        accent = hex_to_rgba(cfg.get("accentColorHex"), (0.22, 0.85, 1.0, 1.0))
        mats = {
            "blade": make_pbr_mat("Mat_Weapon_Blade", hex_to_rgba(cfg.get("bladeColorHex"), (0.78, 0.83, 0.89, 1.0)), metallic=0.90, roughness=0.22),
            "grip": make_pbr_mat("Mat_Weapon_Grip", hex_to_rgba(cfg.get("gripColorHex"), (0.14, 0.11, 0.10, 1.0)), metallic=0.06, roughness=0.80),
            "guard": make_pbr_mat("Mat_Weapon_Guard", hex_to_rgba(cfg.get("guardColorHex"), (0.76, 0.62, 0.34, 1.0)), metallic=0.86, roughness=0.28),
            "accent": make_pbr_mat("Mat_Weapon_Accent", accent, metallic=0.25, roughness=0.16, emission_rgba=accent, emission_strength=3.2),
        }
        _root, sockets = build_procedural_weapon(wtype, length_m, mats)

    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    min_v, max_v = world_mesh_bounds(meshes)
    dims = max_v - min_v
    tri_count = 0
    for o in meshes:
        o.data.calc_loop_triangles()
        tri_count += len(o.data.loop_triangles)

    out_glb = os.path.abspath(cfg["outGlb"])
    out_report = os.path.abspath(cfg["outReport"])
    out_blend = os.path.abspath(cfg["outBlend"]) if cfg.get("outBlend") else ""
    for p in (out_glb, out_report, out_blend):
        if p:
            os.makedirs(os.path.dirname(p), exist_ok=True)

    if out_blend:
        bpy.ops.wm.save_as_mainfile(filepath=out_blend)

    bpy.ops.export_scene.gltf(
        filepath=out_glb,
        export_format="GLB",
        export_yup=True,
        export_extras=True,
        export_apply=False,
    )

    godot_sockets = {k: [round(v[0], 4), round(v[2], 4), round(-v[1], 4)] for k, v in sockets.items()}
    blender_sockets = {k: [round(v[0], 4), round(v[1], 4), round(v[2], 4)] for k, v in sockets.items()}
    report = {
        "blenderVersion": ".".join(str(x) for x in bpy.app.version),
        "mode": mode,
        "weaponType": wtype,
        "lengthM": round(dims.z, 4),
        "lengthAutoScaled": length_auto_scaled,
        "bodyProportion": body_prop,
        "characterHeightM": round(char_height_m, 4) if char_height_m is not None else None,
        "boundingSizeBlenderM": [round(dims.x, 4), round(dims.y, 4), round(dims.z, 4)],
        "boundingSizeGltfM": [round(dims.x, 4), round(dims.z, 4), round(dims.y, 4)],
        "triangleCount": tri_count,
        "meshCount": len(meshes),
        "sockets": godot_sockets,
        "socketsBlenderZUp": blender_sockets,
        "requiredSocketsPresent": all(k in godot_sockets for k in REQUIRED_SOCKETS),
        "outGlb": out_glb.replace("\\", "/"),
        "outBlend": out_blend.replace("\\", "/") if out_blend else "",
        "sourcePath": existing_path.replace("\\", "/"),
    }
    with open(out_report, "w", encoding="utf-8") as rf:
        json.dump(report, rf, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
