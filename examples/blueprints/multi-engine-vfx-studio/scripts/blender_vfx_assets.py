"""Single-responsibility headless Blender VFX mesh & fluid flipbook generator.

Usage:
    blender --background --python-exit-code 1 --python scripts/blender_vfx_assets.py -- --config <cfg.json>
"""

import argparse
import json
import math
import os
import sys

import bmesh
import bpy


def parse_args():
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    parser = argparse.ArgumentParser(description="Build specialized VFX meshes or flipbook sheet in Blender")
    parser.add_argument("--config", required=True)
    return parser.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def create_slash_ribbon(arc_deg=200.0, radius=1.6, width=0.65, segments=36):
    mesh = bpy.data.meshes.new("VFX_SlashRibbon")
    obj = bpy.data.objects.new("VFX_SlashRibbon", mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")

    arc_rad = math.radians(arc_deg)
    start_a = -arc_rad * 0.5
    rings = []
    for i in range(segments + 1):
        u = i / float(segments)
        ang = start_a + arc_rad * u
        taper = math.sin(u * math.pi) ** 0.45
        r_inner = max(0.12, radius - width * taper)
        r_outer = radius + width * 0.15 * taper
        z_lift = 0.08 * math.sin(u * math.pi)
        v_in = bm.verts.new((math.cos(ang) * r_inner, math.sin(ang) * r_inner, z_lift * 0.4))
        v_out = bm.verts.new((math.cos(ang) * r_outer, math.sin(ang) * r_outer, z_lift))
        rings.append((v_in, v_out, u))

    for i in range(segments):
        a_in, a_out, u0 = rings[i]
        b_in, b_out, u1 = rings[i + 1]
        face = bm.faces.new((a_in, a_out, b_out, b_in))
        face.smooth = True
        uvs = [(u0, 0.0), (u0, 1.0), (u1, 1.0), (u1, 0.0)]
        for loop, uv in zip(face.loops, uvs):
            loop[uv_layer].uv = uv

    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return [obj]


def create_magic_circle_meshes(radius=1.8, pillar_height=3.6, segments=40):
    objs = []
    # 1. Ground circle plane raised 0.02m to prevent Z-fighting
    m_disk = bpy.data.meshes.new("VFX_MagicCircle_Ground")
    o_disk = bpy.data.objects.new("VFX_MagicCircle_Ground", m_disk)
    bpy.context.collection.objects.link(o_disk)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    v0 = bm.verts.new((-radius, -radius, 0.02))
    v1 = bm.verts.new((radius, -radius, 0.02))
    v2 = bm.verts.new((radius, radius, 0.02))
    v3 = bm.verts.new((-radius, radius, 0.02))
    f = bm.faces.new((v0, v1, v2, v3))
    for loop, uv in zip(f.loops, [(0, 0), (1, 0), (1, 1), (0, 1)]):
        loop[uv_layer].uv = uv
    bm.to_mesh(m_disk)
    bm.free()
    objs.append(o_disk)

    # 2. Open energy pillar cylinder (V: 0 at base -> 1 at top)
    m_cyl = bpy.data.meshes.new("VFX_MagicBurst_Pillar")
    o_cyl = bpy.data.objects.new("VFX_MagicBurst_Pillar", m_cyl)
    bpy.context.collection.objects.link(o_cyl)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    r_base = radius * 0.58
    r_top = radius * 0.82
    cols = []
    for i in range(segments + 1):
        u = i / float(segments)
        ang = u * math.tau
        vb = bm.verts.new((math.cos(ang) * r_base, math.sin(ang) * r_base, 0.0))
        vt = bm.verts.new((math.cos(ang) * r_top, math.sin(ang) * r_top, pillar_height))
        cols.append((vb, vt, u))
    for i in range(segments):
        b0, t0, u0 = cols[i]
        b1, t1, u1 = cols[i + 1]
        face = bm.faces.new((b0, b1, t1, t0))
        face.smooth = True
        for loop, uv in zip(face.loops, [(u0, 0.0), (u1, 0.0), (u1, 1.0), (u0, 1.0)]):
            loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(m_cyl)
    bm.free()
    objs.append(o_cyl)
    return objs


def create_projectile_impact_meshes(segments=24):
    objs = []
    # Streamlined projectile shell aligned along +Y
    m_proj = bpy.data.meshes.new("VFX_Projectile_Shell")
    o_proj = bpy.data.objects.new("VFX_Projectile_Shell", m_proj)
    bpy.context.collection.objects.link(o_proj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    rings_spec = [(-1.1, 0.02), (-0.45, 0.24), (0.15, 0.34), (0.65, 0.18), (0.95, 0.01)]
    rings = []
    for r_idx, (y_pos, rad) in enumerate(rings_spec):
        v_coord = r_idx / float(len(rings_spec) - 1)
        row = []
        for s in range(segments + 1):
            u = s / float(segments)
            ang = u * math.tau
            row.append((bm.verts.new((math.cos(ang) * rad, y_pos, math.sin(ang) * rad)), u, v_coord))
        rings.append(row)
    for r_idx in range(len(rings) - 1):
        for s in range(segments):
            v00, u0, vv0 = rings[r_idx][s]
            v01, u1, _ = rings[r_idx][s + 1]
            v11, _, vv1 = rings[r_idx + 1][s + 1]
            v10, _, _ = rings[r_idx + 1][s]
            face = bm.faces.new((v00, v01, v11, v10))
            face.smooth = True
            for loop, uv in zip(face.loops, [(u0, vv0), (u1, vv0), (u1, vv1), (u0, vv1)]):
                loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(m_proj)
    bm.free()
    objs.append(o_proj)
    return objs


def create_fluid_proxy_mesh():
    m_quad = bpy.data.meshes.new("VFX_Fluid_Billboard")
    o_quad = bpy.data.objects.new("VFX_Fluid_Billboard", m_quad)
    bpy.context.collection.objects.link(o_quad)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    s = 1.0
    verts = [bm.verts.new((-s, 0.0, -s)), bm.verts.new((s, 0.0, -s)), bm.verts.new((s, 0.0, s)), bm.verts.new((-s, 0.0, s))]
    face = bm.faces.new(verts)
    for loop, uv in zip(face.loops, [(0, 0), (1, 0), (1, 1), (0, 1)]):
        loop[uv_layer].uv = uv
    bm.to_mesh(m_quad)
    bm.free()
    return [o_quad]


def _make_tornado_funnel(
    name="VFX_Tornado_Funnel",
    eye_radius=1.15,
    top_radius=3.15,
    height=5.0,
    radial_segs=44,
    height_segs=26,
    twist_turns=0.65,
    wobble_amp=0.14,
    phase_offset=0.0,
    sway_amp=0.12,
):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    rows = []
    for h_idx in range(height_segs + 1):
        v = h_idx / float(height_segs)
        z = v * height
        # Organic curved S-funnel: grounded flared foot -> tight vortex waist around hero eye -> sweeping storm crown
        foot_flare = 0.24 * math.exp(-((v / 0.11) ** 2))
        crown_flare = (top_radius - eye_radius) * (v ** 1.65)
        rad = eye_radius * (0.78 + 0.28 * v) + crown_flare + foot_flare
        twist = phase_offset + v * math.tau * twist_turns
        # Subtle organic spine bend so the tornado never reads as a rigid machine cone
        cx = sway_amp * math.sin(v * math.pi * 1.45 + phase_offset) * (0.25 + 0.75 * v)
        cy = sway_amp * 0.75 * math.cos(v * math.pi * 1.2 + phase_offset) * (0.25 + 0.75 * v)
        row = []
        for s_idx in range(radial_segs + 1):
            u = s_idx / float(radial_segs)
            ang = u * math.tau + twist
            flute = wobble_amp * (
                0.62 * math.sin(ang * 3.0 + v * 6.0)
                + 0.38 * math.cos(ang * 5.0 - v * 9.0 + phase_offset)
            ) * (0.35 + 0.65 * v)
            r_cur = max(0.35, rad + flute)
            row.append((bm.verts.new((cx + math.cos(ang) * r_cur, cy + math.sin(ang) * r_cur, z)), u, v))
        rows.append(row)
    for h_idx in range(height_segs):
        for s_idx in range(radial_segs):
            v00, u0, vv0 = rows[h_idx][s_idx]
            v01, u1, _ = rows[h_idx][s_idx + 1]
            v11, _, vv1 = rows[h_idx + 1][s_idx + 1]
            v10, _, _ = rows[h_idx + 1][s_idx]
            f = bm.faces.new((v00, v01, v11, v10))
            f.smooth = True
            for loop, uv in zip(f.loops, [(u0, vv0), (u1, vv0), (u1, vv1), (u0, vv1)]):
                loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return obj


def _make_spiral_ribbon(
    name,
    base_radius=1.25,
    top_radius=2.85,
    height=4.7,
    turns=2.3,
    width=0.42,
    angle_offset=0.0,
    z_start=0.12,
    segs=72,
    bank_angle=0.32,
):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    pairs = []
    for i in range(segs + 1):
        u = i / float(segs)
        ang = angle_offset + u * turns * math.tau
        rad = base_radius + (top_radius - base_radius) * (u ** 1.42) + 0.08 * math.sin(u * math.tau * 2.0 + angle_offset)
        z_mid = z_start + u * height
        # Dramatic whip taper (narrow sharp head & tail, bold sweeping belly)
        taper = (math.sin(u * math.pi) ** 0.62) * (0.78 + 0.28 * math.sin(u * math.tau * 1.5))
        half_w = max(0.015, width * 0.5 * taper)
        nx, ny = math.cos(ang), math.sin(ang)
        cx, cy = nx * rad, ny * rad
        dr = math.sin(bank_angle) * half_w
        dz = math.cos(bank_angle) * half_w
        v_bot = bm.verts.new((cx - nx * dr, cy - ny * dr, z_mid - dz))
        v_top = bm.verts.new((cx + nx * dr, cy + ny * dr, z_mid + dz))
        pairs.append((v_bot, v_top, u))
    for i in range(segs):
        b0, t0, u0 = pairs[i]
        b1, t1, u1 = pairs[i + 1]
        f = bm.faces.new((b0, b1, t1, t0))
        f.smooth = True
        for loop, uv in zip(f.loops, [(u0, 0.0), (u1, 0.0), (u1, 1.0), (u0, 1.0)]):
            loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return obj


def _make_crescent_wind_blade(
    name="VFX_Crescent_WindBlade",
    radius=2.05,
    arc_deg=155.0,
    width=0.62,
    z_height=1.95,
    tilt_deg=14.0,
    angle_offset=0.0,
    segs=40,
):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    arc_rad = math.radians(arc_deg)
    tilt_rad = math.radians(tilt_deg)
    start_a = angle_offset - arc_rad * 0.5
    pairs = []
    for i in range(segs + 1):
        u = i / float(segs)
        ang = start_a + arc_rad * u
        # Asymmetric swept blade: razor leading edge around u ~ 0.72, long dissolving whip tail
        taper = (math.sin(u * math.pi) ** 0.55) * (0.55 + 0.65 * math.sin((u ** 0.7) * math.pi))
        r_in = max(0.35, radius - width * 0.85 * taper)
        r_out = radius + width * 0.30 * taper
        z_curve = z_height + math.sin(ang - angle_offset) * radius * math.sin(tilt_rad) + 0.18 * math.sin(u * math.pi)
        v_in = bm.verts.new((math.cos(ang) * r_in, math.sin(ang) * r_in, z_curve - 0.08 * taper))
        v_out = bm.verts.new((math.cos(ang) * r_out, math.sin(ang) * r_out, z_curve + 0.14 * taper))
        pairs.append((v_in, v_out, u))
    for i in range(segs):
        a0, a1, u0 = pairs[i]
        b0, b1, u1 = pairs[i + 1]
        f = bm.faces.new((a0, a1, b1, b0))
        f.smooth = True
        for loop, uv in zip(f.loops, [(u0, 0.0), (u0, 1.0), (u1, 1.0), (u1, 0.0)]):
            loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return obj


def _make_rising_airflow_filaments(name="VFX_Rising_Airflow", eye_radius=1.18, top_radius=2.15, height=4.4, count=10):
    """Multi-strip staggered vertical/twisted wind filaments (replaces old nested hard-edge cylinder)."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    segs = 20
    for idx in range(count):
        base_ang = (idx / float(count)) * math.tau + (idx % 3) * 0.17
        r0 = eye_radius * (0.94 + 0.24 * ((idx * 37) % 10) / 10.0)
        r1 = top_radius * (0.80 + 0.25 * ((idx * 53) % 10) / 10.0)
        z0 = 0.08 + 0.35 * ((idx * 29) % 5) / 5.0
        h_span = height * (0.68 + 0.28 * ((idx * 19) % 4) / 4.0)
        w_base = 0.07 + 0.06 * ((idx * 13) % 3) / 3.0
        twist = 0.55 + 0.35 * ((idx * 11) % 3) / 3.0
        pairs = []
        for s in range(segs + 1):
            v = s / float(segs)
            ang = base_ang + v * twist * math.pi
            rad = r0 + (r1 - r0) * (v ** 1.35)
            z = z0 + v * h_span
            taper = math.sin(v * math.pi) ** 0.65
            hw = max(0.008, w_base * taper)
            tx, ty = -math.sin(ang), math.cos(ang)
            cx, cy = math.cos(ang) * rad, math.sin(ang) * rad
            vl = bm.verts.new((cx - tx * hw, cy - ty * hw, z))
            vr = bm.verts.new((cx + tx * hw, cy + ty * hw, z))
            pairs.append((vl, vr, v))
        for s in range(segs):
            l0, r_0, vv0 = pairs[s]
            l1, r_1, vv1 = pairs[s + 1]
            f = bm.faces.new((l0, r_0, r_1, l1))
            f.smooth = True
            for loop, uv in zip(f.loops, [(0.0, vv0), (1.0, vv0), (1.0, vv1), (0.0, vv1)]):
                loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return obj


def _make_ground_wind_ring(name="VFX_Ground_WindRing", inner_r=0.72, outer_r=3.65, arch_h=0.34, segs=56):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    rings = []
    profile = [
        (inner_r, 0.02, 0.0),
        (inner_r + (outer_r - inner_r) * 0.22, 0.04 + arch_h * 0.72, 0.28),
        (inner_r + (outer_r - inner_r) * 0.55, 0.04 + arch_h, 0.62),
        (outer_r, 0.02, 1.0),
    ]
    for rad, z, vv in profile:
        row = []
        for s_i in range(segs + 1):
            u = s_i / float(segs)
            ang = u * math.tau
            rip = 0.04 * math.sin(ang * 5.0 + vv * 4.0) * (1.0 - abs(vv - 0.5) * 2.0)
            row.append((bm.verts.new((math.cos(ang) * rad, math.sin(ang) * rad, z + rip)), u, vv))
        rings.append(row)
    for r_i in range(len(rings) - 1):
        for s_i in range(segs):
            v00, u0, vv0 = rings[r_i][s_i]
            v01, u1, _ = rings[r_i][s_i + 1]
            v11, _, vv1 = rings[r_i + 1][s_i + 1]
            v10, _, _ = rings[r_i + 1][s_i]
            f = bm.faces.new((v00, v01, v11, v10))
            f.smooth = True
            for loop, uv in zip(f.loops, [(u0, vv0), (u1, vv0), (u1, vv1), (u0, vv1)]):
                loop[uv_layer].uv = uv
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return obj


def _make_rock_debris(name="VFX_Rock_Debris_01", radius=0.14, seed=1):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=radius)
    uv_layer = bm.loops.layers.uv.new("UVMap")
    for idx, v in enumerate(bm.verts):
        k = math.sin((idx + 1) * 12.9898 + seed * 78.233) * 43758.5453
        frac = k - math.floor(k)
        scale = 0.62 + 0.68 * frac
        v.co.x *= scale
        v.co.y *= (0.70 + 0.50 * ((frac * 3.7) % 1.0))
        v.co.z *= (0.58 + 0.62 * ((frac * 7.1) % 1.0))
    for f in bm.faces:
        f.smooth = False
        for li, loop in enumerate(f.loops):
            loop[uv_layer].uv = ((li % 2) * 1.0, (li // 2) * 1.0)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    return obj


def create_vortex_storm_meshes(eye_radius=1.18, top_radius=3.15, height=5.0, mesh_role="all"):
    role = str(mesh_role or "all").strip().lower()
    objs = []
    if role in ("all", "tornado_funnel", "funnel"):
        # Twin counter-twisted organic storm shells (inner bright core shell + outer billowing dark-teal shell)
        objs.append(_make_tornado_funnel("VFX_Tornado_Funnel_Inner", eye_radius=eye_radius * 0.96, top_radius=top_radius * 0.78, height=height * 0.96, twist_turns=0.85, wobble_amp=0.11, phase_offset=0.0, sway_amp=0.09))
        objs.append(_make_tornado_funnel("VFX_Tornado_Funnel_Outer", eye_radius=eye_radius * 1.24, top_radius=top_radius * 1.08, height=height * 1.04, twist_turns=0.55, wobble_amp=0.18, phase_offset=1.7, sway_amp=0.14))
    if role in ("all", "spiral_ribbons", "ribbons"):
        objs.append(_make_spiral_ribbon("VFX_Spiral_Ribbon_01", base_radius=eye_radius * 0.96, top_radius=top_radius * 0.66, height=height * 0.88, turns=2.6, width=0.20, angle_offset=0.0, z_start=0.15, bank_angle=0.35))
        objs.append(_make_spiral_ribbon("VFX_Spiral_Ribbon_02", base_radius=eye_radius * 1.12, top_radius=top_radius * 0.82, height=height * 0.94, turns=2.1, width=0.34, angle_offset=1.35, z_start=0.22, bank_angle=-0.25))
        objs.append(_make_spiral_ribbon("VFX_Spiral_Ribbon_03", base_radius=eye_radius * 1.28, top_radius=top_radius * 0.96, height=height * 0.98, turns=1.8, width=0.46, angle_offset=2.70, z_start=0.10, bank_angle=0.28))
        objs.append(_make_spiral_ribbon("VFX_Spiral_Ribbon_04", base_radius=eye_radius * 1.44, top_radius=top_radius * 1.08, height=height * 1.02, turns=1.5, width=0.52, angle_offset=4.15, z_start=0.30, bank_angle=-0.30))
        objs.append(_make_spiral_ribbon("VFX_Spiral_Ribbon_05", base_radius=eye_radius * 1.04, top_radius=top_radius * 0.74, height=height * 0.80, turns=2.9, width=0.16, angle_offset=5.25, z_start=0.45, bank_angle=0.40))
    if role in ("all", "crescent_blade", "wind_blade"):
        objs.append(_make_crescent_wind_blade("VFX_Crescent_WindBlade_Low", radius=eye_radius * 1.45, arc_deg=145.0, width=0.52, z_height=1.18, tilt_deg=15.0, angle_offset=0.4))
        objs.append(_make_crescent_wind_blade("VFX_Crescent_WindBlade_Mid", radius=eye_radius * 1.72, arc_deg=165.0, width=0.68, z_height=2.25, tilt_deg=-18.0, angle_offset=2.4))
        objs.append(_make_crescent_wind_blade("VFX_Crescent_WindBlade_High", radius=eye_radius * 2.02, arc_deg=150.0, width=0.58, z_height=3.40, tilt_deg=12.0, angle_offset=4.5))
    if role in ("all", "ground_ring", "ground_wave"):
        objs.append(_make_ground_wind_ring("VFX_Ground_WindRing", inner_r=eye_radius * 0.65, outer_r=top_radius * 1.15, arch_h=0.34))
    if role in ("all", "rising_streaks", "updraft"):
        objs.append(_make_rising_airflow_filaments("VFX_Rising_Airflow", eye_radius=eye_radius * 0.96, top_radius=top_radius * 0.74, height=height * 0.92, count=10))
    if role in ("all", "rock_debris", "debris"):
        for idx in range(1, 4):
            rock = _make_rock_debris(f"VFX_Rock_Debris_0{idx}", radius=0.09 + idx * 0.035, seed=idx * 17)
            rock.location = (0.0, 0.0, 0.0)
            objs.append(rock)
    return objs or [_make_tornado_funnel("VFX_Tornado_Funnel_Inner", eye_radius=eye_radius, top_radius=top_radius, height=height)]


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    category = str(cfg.get("vfxCategory") or "slash").strip().lower()
    dimension = str(cfg.get("dimension") or "3d").strip().lower()
    out_glb = cfg["outGlbPath"]
    out_fbx = cfg.get("outFbxPath")
    out_blend = cfg["outBlendPath"]
    out_report = cfg["outReportPath"]

    for p in (out_glb, out_fbx, out_blend, out_report):
        if p:
            os.makedirs(os.path.dirname(os.path.abspath(p)), exist_ok=True)

    clear_scene()
    if dimension == "2d" or category == "fire_smoke_fluid":
        objs = create_fluid_proxy_mesh()
    elif category == "slash":
        objs = create_slash_ribbon(
            arc_deg=float(cfg.get("arcDeg") or 210.0),
            radius=float(cfg.get("radius") or 1.65),
            width=float(cfg.get("width") or 0.65),
        )
    elif category == "magic_circle_burst":
        objs = create_magic_circle_meshes(
            radius=float(cfg.get("radius") or 1.8),
            pillar_height=float(cfg.get("pillarHeight") or 3.6),
        )
    elif category == "vortex_storm":
        objs = create_vortex_storm_meshes(
            eye_radius=float(cfg.get("eyeRadius") or cfg.get("radius") or 1.05),
            top_radius=float(cfg.get("topRadius") or 2.95),
            height=float(cfg.get("pillarHeight") or 4.8),
            mesh_role=str(cfg.get("meshRole") or "all"),
        )
    elif category in ("custom_3d", "composite_layers"):
        objs = create_fluid_proxy_mesh()
    else:
        objs = create_projectile_impact_meshes()

    tri_count = 0
    for obj in objs:
        obj.data.calc_loop_triangles()
        tri_count += len(obj.data.loop_triangles)

    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(out_blend))
    bpy.ops.export_scene.gltf(filepath=os.path.abspath(out_glb), export_format="GLB", export_apply=True)
    if out_fbx:
        bpy.ops.export_scene.fbx(filepath=os.path.abspath(out_fbx), use_selection=False, apply_scale_options="FBX_SCALE_ALL")

    part_glbs = []
    if len(objs) > 1 or bool(cfg.get("exportParts", category in ("vortex_storm", "composite_layers", "custom_3d"))):
        parts_dir = os.path.join(os.path.dirname(os.path.abspath(out_glb)), "parts")
        os.makedirs(parts_dir, exist_ok=True)
        for obj in objs:
            for o in bpy.context.scene.objects:
                o.select_set(o == obj)
            part_path = os.path.join(parts_dir, f"{obj.name}.glb")
            bpy.ops.export_scene.gltf(filepath=part_path, export_format="GLB", use_selection=True, export_apply=True)
            part_glbs.append({"name": obj.name, "path": part_path.replace("\\", "/")})

    report = {
        "category": category,
        "dimension": dimension,
        "objects": [o.name for o in objs],
        "partGlbs": part_glbs,
        "triangleCount": tri_count,
        "hasUv": all(len(o.data.uv_layers) > 0 for o in objs),
        "glbPath": out_glb,
        "fbxPath": out_fbx or "",
        "blendPath": out_blend,
    }
    with open(out_report, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
