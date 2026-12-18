"""Deterministic Modern Godot 4 Cohesive Multi-Layer VFX Scene Bundle Generator.

Builds a real, self-contained, loadable Godot 4 `vfx_main.tscn` bundle with:
  - 5 distinct bespoke `.gdshader` shaders:
      1. `storm_funnel_erosion.gdshader`  (vertex displacement + dual FBM erosion + 3-stop color ramp + dynamic foreground fade)
      2. `wind_ribbon_stylized.gdshader`  (fluttering anime energy ribbons + sharp glowing filament + erosion dissolve)
      3. `crescent_blade_hdr.gdshader`    (HDR razor leading edge triggering ACES bloom + eroding turbulent wake)
      4. `ground_shockwave.gdshader`      (radial outward wave ripple + double-sided vortex skirt)
      5. `air_distortion.gdshader`        (screen-space `hint_screen_texture` refraction masked away from character eye)
  - `vfx_controller.gd`: mounts all 5 toggleable layers (`[1-5]` hotkeys supported via `get_layer_names()` / `set_layer_visible()`),
    loads real exported Blender GLB parts & domain-warped FBM PNG textures, spawns 4 real `GPUParticles3D` systems
    (3D tumbling rock debris, velocity-stretched HDR wind sparks, rising star motes, churning base storm mist),
    and drives pulsing storm core & ground bounce lights.
  - Copies all required `.glb` parts & `.png` textures into the bundle directory so the bundle is 100% portable
    across Godot projects (Expert 3 QA stage -> Expert 4 Composite stage -> final game delivery).

Usage:
    python scripts/build_cohesive_vfx_bundle.py --config <bundle-config.json>
"""

import argparse
import glob
import json
import os
import shutil


STORM_FUNNEL_SHADER = """shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_back, unshaded;

uniform vec3 dark_color : source_color = vec3(0.03, 0.14, 0.22);
uniform vec3 mid_color : source_color = vec3(0.12, 0.72, 0.86);
uniform vec3 hot_color : source_color = vec3(0.82, 0.99, 1.0);
uniform float base_alpha = 0.62;
uniform float erosion_cutoff = 0.34;
uniform float erosion_softness = 0.18;
uniform float front_fade = 0.32;
uniform float emission_energy = 2.6;
uniform float scroll_u = 0.72;
uniform float scroll_v = 0.95;
uniform float disp_amp = 0.14;
uniform float disp_freq = 5.5;
uniform float shell_bias = 0.0;
uniform sampler2D streak_tex : source_color, repeat_enable;
uniform sampler2D dissolve_tex : source_color, repeat_enable;
uniform sampler2D smoke_tex : source_color, repeat_enable;
uniform bool has_textures = false;

varying vec3 v_world_pos;
varying float v_height_t;

void vertex() {
	v_height_t = UV.y;
	float wave = sin(UV.y * disp_freq + TIME * 4.8 + UV.x * 12.56637) * 0.6
		+ cos(UV.y * disp_freq * 1.9 - TIME * 6.2 + UV.x * 18.8495) * 0.4;
	float env = smoothstep(0.0, 0.18, UV.y) * (0.45 + 0.55 * UV.y);
	VERTEX += NORMAL * (wave * disp_amp * env);
	// Organic lateral storm sway increasing toward upper crown
	VERTEX.x += sin(TIME * 2.6 + UV.y * 3.8 + shell_bias) * 0.10 * UV.y;
	VERTEX.z += cos(TIME * 2.2 + UV.y * 3.2 - shell_bias) * 0.10 * UV.y;
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}

void fragment() {
	vec2 uv_flow = vec2(UV.x * 2.0 + TIME * scroll_u, UV.y * 1.35 - TIME * scroll_v);
	vec2 uv_erode = vec2(UV.x * 3.0 - TIME * scroll_u * 0.55, UV.y * 2.1 - TIME * scroll_v * 1.25);
	vec2 uv_smoke = vec2(UV.x * 1.5 + TIME * scroll_u * 0.38, UV.y * 1.0 - TIME * scroll_v * 0.65);

	float streak = 0.5 + 0.5 * sin(uv_flow.x * 18.85 + sin(uv_flow.y * 9.42) * 1.8);
	float erode = 0.5 + 0.5 * sin(uv_erode.x * 12.56 - uv_erode.y * 15.70);
	float smoke = 0.5 + 0.5 * cos(uv_smoke.x * 9.42 + uv_smoke.y * 6.28);
	if (has_textures) {
		streak = texture(streak_tex, uv_flow).r;
		erode = texture(dissolve_tex, uv_erode).r;
		smoke = texture(smoke_tex, uv_smoke).r;
	}

	// Feather top & bottom completely with noisy dissolve so NO hard geometric cone rim ever appears!
	float top_dissolve = 1.0 - smoothstep(0.56 - erode * 0.18, 0.98, v_height_t);
	float bot_fade = smoothstep(0.0, 0.14 + erode * 0.08, v_height_t);
	float v_mask = top_dissolve * bot_fade;

	// Stylized dual-noise erosion cutout + sharp bright filaments
	float combined = streak * 0.62 + smoke * 0.38;
	float cut = smoothstep(erosion_cutoff, erosion_cutoff + erosion_softness, combined * (0.65 + 0.55 * erode));
	float filament = smoothstep(0.62, 0.88, streak * (0.55 + 0.65 * erode));
	float fres = pow(1.0 - clamp(abs(dot(NORMAL, VIEW)), 0.0, 1.0), 1.65);

	// Dynamic camera-relative foreground fade: keep the storm eye & character silhouette razor clear!
	vec2 to_cam = normalize(CAMERA_POSITION_WORLD.xz + vec2(0.0001));
	vec2 to_frag = normalize(v_world_pos.xz + vec2(0.0001));
	float front_align = smoothstep(0.08, 0.80, dot(to_cam, to_frag));
	// Extra face-zone clearance band around character head/torso height (1.3m .. 3.2m)
	float hero_band = smoothstep(1.0, 1.45, v_world_pos.y) * (1.0 - smoothstep(2.95, 3.55, v_world_pos.y));
	float front_mul = mix(1.0, clamp(front_fade * mix(1.0, 0.58, hero_band), 0.10, 0.44), front_align);

	// 3-stop modern stylized color ramp: deep storm teal -> vivid cyan -> HDR bright filaments
	vec3 ramp = mix(dark_color, mid_color, smoothstep(0.15, 0.68, combined + fres * 0.35));
	ramp = mix(ramp, hot_color, clamp(filament * 0.85 + fres * 0.45, 0.0, 1.0));

	float alpha = clamp(base_alpha * v_mask * (cut * 0.78 + fres * 0.45 * cut) * front_mul, 0.0, 0.90);
	ALBEDO = ramp;
	EMISSION = ramp * emission_energy * (0.35 + filament * 1.15 + fres * 0.65) * front_mul;
	ALPHA = alpha;
}
"""

WIND_RIBBON_SHADER = """shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, unshaded;

uniform vec3 edge_color : source_color = vec3(0.08, 0.68, 0.88);
uniform vec3 core_color : source_color = vec3(0.88, 1.0, 1.0);
uniform float base_alpha = 0.82;
uniform float front_fade = 0.28;
uniform float emission_energy = 3.4;
uniform float scroll_speed = 1.65;
uniform float ribbon_seed = 0.0;
uniform sampler2D streak_tex : source_color, repeat_enable;
uniform sampler2D dissolve_tex : source_color, repeat_enable;
uniform bool has_textures = false;

varying vec3 v_world_pos;

void vertex() {
	float flutter = sin(UV.x * 16.0 - TIME * 9.5 + ribbon_seed) * 0.06 * sin(UV.x * 3.14159);
	VERTEX += NORMAL * flutter;
	VERTEX.y += cos(UV.x * 10.0 - TIME * 6.0 + ribbon_seed) * 0.04;
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}

void fragment() {
	vec2 uv_s = vec2(UV.x * 2.4 - TIME * scroll_speed, UV.y);
	vec2 uv_d = vec2(UV.x * 3.2 - TIME * scroll_speed * 0.72, UV.y * 1.4);
	float s = 0.5 + 0.5 * sin(uv_s.x * 18.0 + uv_s.y * 6.0);
	float d = 0.5 + 0.5 * cos(uv_d.x * 11.0 - uv_d.y * 8.0);
	if (has_textures) {
		s = texture(streak_tex, uv_s).r;
		d = texture(dissolve_tex, uv_d).r;
	}

	// Crisp stylized anime brush profile across ribbon width V and tapered head/tail along U
	float u_env = smoothstep(0.0, 0.14, UV.x) * (1.0 - smoothstep(0.76, 1.0, UV.x));
	float v_core = exp(-pow((UV.y - 0.54) / 0.16, 2.0));
	float v_body = smoothstep(0.02, 0.24, UV.y) * (1.0 - smoothstep(0.76, 0.98, UV.y));
	float brush = smoothstep(0.24, 0.68, (s * 0.7 + d * 0.3) * v_body + v_core * 0.45);
	float razor = smoothstep(0.55, 0.90, v_core * (0.65 + 0.55 * s));

	vec2 to_cam = normalize(CAMERA_POSITION_WORLD.xz + vec2(0.0001));
	vec2 to_frag = normalize(v_world_pos.xz + vec2(0.0001));
	float front_align = smoothstep(0.12, 0.82, dot(to_cam, to_frag));
	float front_mul = mix(1.0, clamp(front_fade, 0.14, 0.42), front_align);

	vec3 col = mix(edge_color, core_color, clamp(razor * 0.9 + s * 0.25, 0.0, 1.0));
	float alpha = clamp(base_alpha * u_env * brush * front_mul, 0.0, 0.95);
	ALBEDO = col;
	EMISSION = col * emission_energy * (0.45 + razor * 1.35) * front_mul;
	ALPHA = alpha;
}
"""

CRESCENT_BLADE_SHADER = """shader_type spatial;
render_mode blend_add, depth_draw_never, cull_disabled, unshaded;

uniform vec3 outer_color : source_color = vec3(0.16, 0.85, 1.0);
uniform vec3 razor_color : source_color = vec3(0.95, 1.0, 1.0);
uniform float emission_energy = 4.6;
uniform float front_fade = 0.26;
uniform sampler2D blade_tex : source_color, repeat_disable;
uniform sampler2D dissolve_tex : source_color, repeat_enable;
uniform bool has_textures = false;

varying vec3 v_world_pos;

void vertex() {
	float pulse = 1.0 + 0.04 * sin(TIME * 11.0 + UV.x * 6.28);
	VERTEX.xz *= pulse;
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}

void fragment() {
	float b_val = smoothstep(0.05, 0.25, UV.x) * (1.0 - smoothstep(0.65, 0.98, UV.x)) * exp(-pow((UV.y - 0.62) / 0.16, 2.0));
	float er = 0.6;
	if (has_textures) {
		b_val = texture(blade_tex, UV).r;
		er = texture(dissolve_tex, vec2(UV.x * 2.5 - TIME * 2.4, UV.y * 1.5)).r;
	}
	float sharp_edge = smoothstep(0.46, 0.86, b_val);
	float wake = smoothstep(0.14, 0.62, b_val * (0.55 + 0.70 * er));

	vec2 to_cam = normalize(CAMERA_POSITION_WORLD.xz + vec2(0.0001));
	vec2 to_frag = normalize(v_world_pos.xz + vec2(0.0001));
	float front_align = smoothstep(0.15, 0.85, dot(to_cam, to_frag));
	float front_mul = mix(1.0, clamp(front_fade, 0.15, 0.40), front_align);

	vec3 col = mix(outer_color, razor_color, sharp_edge);
	float alpha = clamp(wake * front_mul, 0.0, 1.0);
	ALBEDO = col;
	EMISSION = col * emission_energy * (0.45 + sharp_edge * 1.45) * front_mul;
	ALPHA = alpha;
}
"""

GROUND_SHOCKWAVE_SHADER = """shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, unshaded;

uniform vec3 outer_color : source_color = vec3(0.06, 0.44, 0.58);
uniform vec3 wave_color : source_color = vec3(0.32, 0.94, 1.0);
uniform vec3 core_color : source_color = vec3(0.92, 1.0, 1.0);
uniform float emission_energy = 2.9;
uniform sampler2D wave_tex : source_color, repeat_enable;
uniform sampler2D swirl_tex : source_color, repeat_enable;
uniform bool has_textures = false;

void vertex() {
	float rip = sin(UV.y * 14.0 - TIME * 8.0) * 0.045 * sin(UV.y * 3.14159);
	VERTEX.y += rip;
}

void fragment() {
	// UV.x wraps 0..1 around circumference, UV.y goes 0 (inner) -> 1 (outer)
	float r_env = smoothstep(0.0, 0.16, UV.y) * (1.0 - smoothstep(0.72, 1.0, UV.y));
	vec2 uv_swirl = vec2(UV.x * 2.0 + TIME * 0.85, fract(UV.y * 1.4 - TIME * 0.95));
	vec2 uv_polar = vec2(0.5 + cos(UV.x * 6.28318 + TIME * 2.4) * UV.y * 0.48, 0.5 + sin(UV.x * 6.28318 + TIME * 2.4) * UV.y * 0.48);

	float w = 0.5 + 0.5 * sin(UV.y * 18.0 - TIME * 7.5);
	float sw = 0.5 + 0.5 * cos(UV.x * 24.0 + UV.y * 10.0 + TIME * 5.0);
	if (has_textures) {
		w = texture(wave_tex, uv_polar).r;
		sw = texture(swirl_tex, uv_polar).r;
	}
	float pulse_ring = exp(-pow((fract(UV.y - TIME * 0.65) - 0.5) / 0.14, 2.0)) * r_env;
	float density = clamp((w * 0.72 + sw * 0.45 + pulse_ring * 0.55) * r_env, 0.0, 1.0);
	float hot = smoothstep(0.52, 0.88, density);

	vec3 col = mix(outer_color, wave_color, smoothstep(0.15, 0.62, density));
	col = mix(col, core_color, hot * 0.85);
	ALBEDO = col;
	EMISSION = col * emission_energy * (0.35 + hot * 1.25);
	ALPHA = clamp(density * 0.86, 0.0, 0.92);
}
"""

AIR_DISTORTION_SHADER = """shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_back, unshaded;

uniform sampler2D screen_tex : hint_screen_texture, filter_linear_mipmap;
uniform sampler2D normal_tex : repeat_enable;
uniform float distortion_strength = 0.014;
uniform bool has_textures = false;

varying vec3 v_world_pos;

void fragment() {
	vec2 uv_n = vec2(UV.x * 2.5 + TIME * 0.9, UV.y * 2.0 - TIME * 1.3);
	vec2 n_off = vec2(sin(uv_n.x * 18.0), cos(uv_n.y * 18.0)) * 0.35;
	if (has_textures) {
		n_off = texture(normal_tex, uv_n).rg * 2.0 - 1.0;
	}
	// Edge-only Fresnel distortion; mask out the character center so face/hands stay 100% crisp!
	float fres = pow(1.0 - clamp(abs(dot(NORMAL, VIEW)), 0.0, 1.0), 2.2);
	float v_mask = smoothstep(0.05, 0.22, UV.y) * (1.0 - smoothstep(0.72, 0.96, UV.y));
	vec2 to_cam = normalize(CAMERA_POSITION_WORLD.xz + vec2(0.0001));
	vec2 to_frag = normalize(v_world_pos.xz + vec2(0.0001));
	float side_only = 1.0 - smoothstep(0.20, 0.72, dot(to_cam, to_frag));
	float mask = fres * v_mask * side_only;
	vec2 sample_uv = clamp(SCREEN_UV + n_off * distortion_strength * mask, vec2(0.002), vec2(0.998));
	ALBEDO = texture(screen_tex, sample_uv).rgb;
	ALPHA = clamp(mask * 0.78, 0.0, 0.78);
}

void vertex() {
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}
"""

PARTICLE_WIND_STREAK_SHADER = """shader_type spatial;
render_mode blend_add, depth_draw_never, cull_disabled, unshaded;

void fragment() {
	float x_fade = exp(-pow((UV.x - 0.5) / 0.15, 2.0));
	float y_taper = smoothstep(0.02, 0.34, UV.y) * (1.0 - smoothstep(0.66, 0.98, UV.y));
	float core = x_fade * y_taper;
	vec3 col = mix(vec3(0.16, 0.86, 1.0), vec3(0.95, 1.0, 1.0), smoothstep(0.35, 0.90, core));
	ALBEDO = col;
	EMISSION = col * 3.2 * core;
	ALPHA = clamp(core * 0.92, 0.0, 0.95);
}
"""

PARTICLE_DUST_PUFF_SHADER = """shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, unshaded;

uniform sampler2D smoke_tex : source_color, repeat_enable;
uniform bool has_tex = false;

void vertex() {
	mat4 mat_world = mat4(
		normalize(INV_VIEW_MATRIX[0]),
		normalize(INV_VIEW_MATRIX[1]),
		normalize(INV_VIEW_MATRIX[2]),
		MODEL_MATRIX[3]
	);
	mat_world = mat_world * mat4(
		vec4(length(MODEL_MATRIX[0].xyz), 0.0, 0.0, 0.0),
		vec4(0.0, length(MODEL_MATRIX[1].xyz), 0.0, 0.0),
		vec4(0.0, 0.0, length(MODEL_MATRIX[2].xyz), 0.0),
		vec4(0.0, 0.0, 0.0, 1.0)
	);
	MODELVIEW_MATRIX = VIEW_MATRIX * mat_world;
}

void fragment() {
	float d = length(UV - vec2(0.5)) * 2.0;
	float rad_mask = smoothstep(0.88, 0.12, d);
	float n = 0.65;
	if (has_tex) {
		n = texture(smoke_tex, UV * 1.15 + vec2(TIME * 0.10, -TIME * 0.16)).r;
	}
	float puff = pow(rad_mask, 1.85) * smoothstep(0.16, 0.86, n);
	vec3 col = mix(vec3(0.03, 0.15, 0.24), vec3(0.16, 0.64, 0.82), puff);
	ALBEDO = col;
	EMISSION = col * 0.72;
	ALPHA = clamp(puff * 0.30, 0.0, 0.34);
}
"""

PARTICLE_DEBRIS_ROCK_SHADER = """shader_type spatial;
render_mode cull_back;

void fragment() {
	float fres = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 3.0);
	ALBEDO = vec3(0.09, 0.11, 0.15);
	ROUGHNESS = 0.85;
	METALLIC = 0.12;
	EMISSION = vec3(0.18, 0.78, 0.94) * fres * 0.60;
}
"""

VFX_CONTROLLER_GD = """extends Node3D

@export var front_fade_factor: float = 0.32
@export var bundle_base_res: String = "res://active_vfx"

var _layer_nodes: Array[Node3D] = []
var _layer_names: Array[String] = []
var _spin_speeds: Array[float] = []
var _fade_materials: Array[ShaderMaterial] = []
var _core_light: OmniLight3D = null
var _ground_light: OmniLight3D = null
var _time: float = 0.0
var _particle_count: int = 0
var _shader_count: int = 0

func _ready() -> void:
	_build_all_layers()

func _res_path(rel: String) -> String:
	var base: String = bundle_base_res.trim_suffix("/")
	if base == "":
		var self_path: String = ""
		if get_script() != null:
			self_path = str(get_script().resource_path)
		if self_path != "":
			base = self_path.get_base_dir()
		else:
			base = "res://active_vfx"
	return base + "/" + rel.trim_prefix("/")

func _load_tex(rel: String) -> Texture2D:
	var p: String = _res_path(rel)
	if ResourceLoader.exists(p):
		var r: Resource = load(p)
		if r is Texture2D:
			return r as Texture2D
	var abs_p: String = ProjectSettings.globalize_path(p)
	if FileAccess.file_exists(abs_p):
		var img: Image = Image.new()
		if img.load(abs_p) == OK:
			return ImageTexture.create_from_image(img)
	return null

func _load_shader(rel: String) -> Shader:
	var p: String = _res_path(rel)
	if ResourceLoader.exists(p):
		var r: Resource = load(p)
		if r is Shader:
			return r as Shader
	var abs_p: String = ProjectSettings.globalize_path(p)
	if FileAccess.file_exists(abs_p):
		var sh: Shader = Shader.new()
		sh.code = FileAccess.get_file_as_string(abs_p)
		return sh
	return null

func _load_glb(rel: String) -> Node3D:
	var abs_p: String = ProjectSettings.globalize_path(_res_path(rel))
	if not FileAccess.file_exists(abs_p):
		return null
	var gltf: GLTFDocument = GLTFDocument.new()
	var st: GLTFState = GLTFState.new()
	if gltf.append_from_file(abs_p, st) == OK:
		var inst: Node = gltf.generate_scene(st)
		if inst is Node3D:
			return inst as Node3D
	return null

func _apply_mat(root: Node, mat: Material) -> void:
	if root is MeshInstance3D:
		(root as MeshInstance3D).material_override = mat
	for c in root.get_children():
		_apply_mat(c, mat)

func _make_layer(display_name: String, spin_rad_s: float) -> Node3D:
	var n: Node3D = Node3D.new()
	n.name = "Layer_%d" % (_layer_nodes.size() + 1)
	add_child(n)
	_layer_nodes.append(n)
	_layer_names.append(display_name)
	_spin_speeds.append(spin_rad_s)
	return n

func _build_all_layers() -> void:
	var tex_streak: Texture2D = _load_tex("textures/tex_flow_streaks.png")
	var tex_dissolve: Texture2D = _load_tex("textures/tex_dissolve_noise.png")
	var tex_smoke: Texture2D = _load_tex("textures/tex_smoke_noise.png")
	var tex_blade: Texture2D = _load_tex("textures/tex_wind_blade_gradient.png")
	var tex_wave: Texture2D = _load_tex("textures/tex_ground_wave.png")
	var tex_swirl: Texture2D = _load_tex("textures/tex_vortex_swirl.png")
	var tex_star: Texture2D = _load_tex("textures/tex_spark_star.png")
	var tex_norm: Texture2D = _load_tex("textures/tex_distortion_normal.png")

	var sh_funnel: Shader = _load_shader("shaders/storm_funnel_erosion.gdshader")
	var sh_ribbon: Shader = _load_shader("shaders/wind_ribbon_stylized.gdshader")
	var sh_blade: Shader = _load_shader("shaders/crescent_blade_hdr.gdshader")
	var sh_ground: Shader = _load_shader("shaders/ground_shockwave.gdshader")
	var sh_distort: Shader = _load_shader("shaders/air_distortion.gdshader")

	# === Layer 1: 核心风眼与纵向上升气流 + 上升能量星芒粒子 ===
	var l1: Node3D = _make_layer("L1·核心风眼与上升流", 1.05)
	var rising_node: Node3D = _load_glb("meshes/VFX_Rising_Airflow.glb")
	if rising_node != null and sh_ribbon != null:
		var m_rise: ShaderMaterial = ShaderMaterial.new()
		m_rise.shader = sh_ribbon
		m_rise.set_shader_parameter("edge_color", Color(0.18, 0.88, 0.98))
		m_rise.set_shader_parameter("core_color", Color(0.92, 1.0, 1.0))
		m_rise.set_shader_parameter("base_alpha", 0.56)
		m_rise.set_shader_parameter("front_fade", clampf(front_fade_factor * 0.65, 0.12, 0.30))
		m_rise.set_shader_parameter("emission_energy", 2.8)
		m_rise.set_shader_parameter("scroll_speed", 2.1)
		if tex_streak != null and tex_dissolve != null:
			m_rise.set_shader_parameter("streak_tex", tex_streak)
			m_rise.set_shader_parameter("dissolve_tex", tex_dissolve)
			m_rise.set_shader_parameter("has_textures", true)
		_apply_mat(rising_node, m_rise)
		_fade_materials.append(m_rise)
		_shader_count += 1
		l1.add_child(rising_node)
	_spawn_energy_star_particles(l1, tex_star)

	# === Layer 2: 5 条错位螺旋风带 ===
	var l2: Node3D = _make_layer("L2·多条螺旋风带", 2.15)
	for r_idx in range(1, 6):
		var r_node: Node3D = _load_glb("meshes/VFX_Spiral_Ribbon_%02d.glb" % r_idx)
		if r_node != null and sh_ribbon != null:
			var m_rib: ShaderMaterial = ShaderMaterial.new()
			m_rib.shader = sh_ribbon
			var is_accent: bool = (r_idx % 2 == 1)
			m_rib.set_shader_parameter("edge_color", Color(0.10, 0.82, 0.95) if is_accent else Color(0.06, 0.55, 0.78))
			m_rib.set_shader_parameter("core_color", Color(0.92, 1.0, 1.0) if is_accent else Color(0.65, 0.96, 1.0))
			m_rib.set_shader_parameter("base_alpha", 0.86 if is_accent else 0.64)
			m_rib.set_shader_parameter("front_fade", clampf(front_fade_factor * 0.82, 0.14, 0.36))
			m_rib.set_shader_parameter("emission_energy", 3.6 if is_accent else 2.2)
			m_rib.set_shader_parameter("scroll_speed", 1.45 + float(r_idx) * 0.25)
			m_rib.set_shader_parameter("ribbon_seed", float(r_idx) * 1.73)
			if tex_streak != null and tex_dissolve != null:
				m_rib.set_shader_parameter("streak_tex", tex_streak)
				m_rib.set_shader_parameter("dissolve_tex", tex_dissolve)
				m_rib.set_shader_parameter("has_textures", true)
			_apply_mat(r_node, m_rib)
			_fade_materials.append(m_rib)
			_shader_count += 1
			l2.add_child(r_node)

	# === Layer 3: 双壳有机变形龙卷风主体（内亮芯风墙 + 外深青侵蚀烟雾壳 + 空气折射壳）===
	var l3: Node3D = _make_layer("L3·双壳龙卷风主体", 1.55)
	var funnel_inner: Node3D = _load_glb("meshes/VFX_Tornado_Funnel_Inner.glb")
	if funnel_inner != null and sh_funnel != null:
		var m_fi: ShaderMaterial = ShaderMaterial.new()
		m_fi.shader = sh_funnel
		m_fi.set_shader_parameter("dark_color", Color(0.03, 0.18, 0.28))
		m_fi.set_shader_parameter("mid_color", Color(0.14, 0.76, 0.90))
		m_fi.set_shader_parameter("hot_color", Color(0.86, 0.99, 1.0))
		m_fi.set_shader_parameter("base_alpha", 0.68)
		m_fi.set_shader_parameter("erosion_cutoff", 0.30)
		m_fi.set_shader_parameter("erosion_softness", 0.20)
		m_fi.set_shader_parameter("front_fade", clampf(front_fade_factor * 0.85, 0.14, 0.32))
		m_fi.set_shader_parameter("emission_energy", 2.4)
		m_fi.set_shader_parameter("scroll_u", 0.88)
		m_fi.set_shader_parameter("scroll_v", 1.15)
		m_fi.set_shader_parameter("disp_amp", 0.12)
		m_fi.set_shader_parameter("shell_bias", 0.0)
		if tex_streak != null and tex_dissolve != null and tex_smoke != null:
			m_fi.set_shader_parameter("streak_tex", tex_streak)
			m_fi.set_shader_parameter("dissolve_tex", tex_dissolve)
			m_fi.set_shader_parameter("smoke_tex", tex_smoke)
			m_fi.set_shader_parameter("has_textures", true)
		_apply_mat(funnel_inner, m_fi)
		_fade_materials.append(m_fi)
		_shader_count += 1
		l3.add_child(funnel_inner)

	var funnel_outer: Node3D = _load_glb("meshes/VFX_Tornado_Funnel_Outer.glb")
	if funnel_outer != null and sh_funnel != null:
		var m_fo: ShaderMaterial = ShaderMaterial.new()
		m_fo.shader = sh_funnel
		m_fo.set_shader_parameter("dark_color", Color(0.015, 0.08, 0.15))
		m_fo.set_shader_parameter("mid_color", Color(0.08, 0.48, 0.66))
		m_fo.set_shader_parameter("hot_color", Color(0.48, 0.92, 1.0))
		m_fo.set_shader_parameter("base_alpha", 0.82)
		m_fo.set_shader_parameter("erosion_cutoff", 0.22)
		m_fo.set_shader_parameter("erosion_softness", 0.26)
		m_fo.set_shader_parameter("front_fade", clampf(front_fade_factor * 0.95, 0.16, 0.36))
		m_fo.set_shader_parameter("emission_energy", 1.75)
		m_fo.set_shader_parameter("scroll_u", 0.56)
		m_fo.set_shader_parameter("scroll_v", 0.78)
		m_fo.set_shader_parameter("disp_amp", 0.18)
		m_fo.set_shader_parameter("shell_bias", 2.1)
		if tex_streak != null and tex_dissolve != null and tex_smoke != null:
			m_fo.set_shader_parameter("streak_tex", tex_streak)
			m_fo.set_shader_parameter("dissolve_tex", tex_dissolve)
			m_fo.set_shader_parameter("smoke_tex", tex_smoke)
			m_fo.set_shader_parameter("has_textures", true)
		_apply_mat(funnel_outer, m_fo)
		_fade_materials.append(m_fo)
		_shader_count += 1
		l3.add_child(funnel_outer)

	# Air refraction distortion shell slightly outside outer funnel
	var distort_shell: Node3D = _load_glb("meshes/VFX_Tornado_Funnel_Outer.glb")
	if distort_shell != null and sh_distort != null:
		distort_shell.scale = Vector3(1.07, 1.02, 1.07)
		var m_dis: ShaderMaterial = ShaderMaterial.new()
		m_dis.shader = sh_distort
		m_dis.set_shader_parameter("distortion_strength", 0.014)
		if tex_norm != null:
			m_dis.set_shader_parameter("normal_tex", tex_norm)
			m_dis.set_shader_parameter("has_textures", true)
		_apply_mat(distort_shell, m_dis)
		_shader_count += 1
		l3.add_child(distort_shell)

	# === Layer 4: 3 道空中斜切高速月牙风刃 + 拉丝能量火星 ===
	var l4: Node3D = _make_layer("L4·三层月牙风刃与风丝", 3.65)
	for b_name in ["VFX_Crescent_WindBlade_Low.glb", "VFX_Crescent_WindBlade_Mid.glb", "VFX_Crescent_WindBlade_High.glb"]:
		var b_node: Node3D = _load_glb("meshes/" + b_name)
		if b_node != null and sh_blade != null:
			var m_bl: ShaderMaterial = ShaderMaterial.new()
			m_bl.shader = sh_blade
			m_bl.set_shader_parameter("outer_color", Color(0.18, 0.88, 1.0))
			m_bl.set_shader_parameter("razor_color", Color(0.96, 1.0, 1.0))
			m_bl.set_shader_parameter("emission_energy", 4.6)
			m_bl.set_shader_parameter("front_fade", clampf(front_fade_factor * 0.78, 0.16, 0.34))
			if tex_blade != null and tex_dissolve != null:
				m_bl.set_shader_parameter("blade_tex", tex_blade)
				m_bl.set_shader_parameter("dissolve_tex", tex_dissolve)
				m_bl.set_shader_parameter("has_textures", true)
			_apply_mat(b_node, m_bl)
			_fade_materials.append(m_bl)
			_shader_count += 1
			l4.add_child(b_node)
	_spawn_wind_spark_streaks(l4)

	# === Layer 5: 地面双环气浪冲击波 + 底部旋尘烟雾 + 3D 碎石卷起粒子 ===
	var l5: Node3D = _make_layer("L5·地面风圈、碎石与旋尘", 0.95)
	var ground_node: Node3D = _load_glb("meshes/VFX_Ground_WindRing.glb")
	if ground_node != null and sh_ground != null:
		var m_gr: ShaderMaterial = ShaderMaterial.new()
		m_gr.shader = sh_ground
		m_gr.set_shader_parameter("outer_color", Color(0.05, 0.36, 0.50))
		m_gr.set_shader_parameter("wave_color", Color(0.28, 0.92, 1.0))
		m_gr.set_shader_parameter("core_color", Color(0.94, 1.0, 1.0))
		m_gr.set_shader_parameter("emission_energy", 3.1)
		if tex_wave != null and tex_swirl != null:
			m_gr.set_shader_parameter("wave_tex", tex_wave)
			m_gr.set_shader_parameter("swirl_tex", tex_swirl)
			m_gr.set_shader_parameter("has_textures", true)
		_apply_mat(ground_node, m_gr)
		_shader_count += 1
		l5.add_child(ground_node)
	_spawn_ground_dust_particles(l5, tex_smoke)
	_spawn_debris_rock_particles(l5)

	# === Dynamic Storm Lighting (Balanced so hero outfit & legs never blow out!) ===
	_core_light = OmniLight3D.new()
	_core_light.name = "StormCoreLight"
	_core_light.position = Vector3(0.0, 2.15, -1.35)
	_core_light.light_color = Color(0.28, 0.88, 1.0)
	_core_light.light_energy = 1.45
	_core_light.omni_range = 8.5
	add_child(_core_light)

	_ground_light = OmniLight3D.new()
	_ground_light.name = "StormGroundBounceLight"
	_ground_light.position = Vector3(0.0, 0.85, 0.0)
	_ground_light.light_color = Color(0.14, 0.78, 0.96)
	_ground_light.light_energy = 1.55
	_ground_light.omni_range = 7.5
	add_child(_ground_light)

func _spawn_wind_spark_streaks(parent: Node3D) -> void:
	var p: GPUParticles3D = GPUParticles3D.new()
	p.name = "WindSparksParticles"
	p.amount = 72
	p.lifetime = 1.5
	p.preprocess = 1.5
	p.visibility_aabb = AABB(Vector3(-5, -1, -5), Vector3(10, 8, 10))

	var pm: ParticleProcessMaterial = ParticleProcessMaterial.new()
	pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_RING
	pm.emission_ring_radius = 2.55
	pm.emission_ring_inner_radius = 1.48
	pm.emission_ring_height = 0.8
	pm.emission_ring_axis = Vector3.UP
	pm.direction = Vector3(0.0, 1.0, 0.0)
	pm.spread = 22.0
	pm.initial_velocity_min = 2.0
	pm.initial_velocity_max = 3.8
	pm.gravity = Vector3(0.0, 0.5, 0.0)
	pm.orbit_velocity_min = 0.65
	pm.orbit_velocity_max = 1.15
	pm.radial_accel_min = 0.45
	pm.radial_accel_max = 0.95
	pm.scale_min = 0.45
	pm.scale_max = 1.10
	pm.particle_flag_align_y = true
	p.process_material = pm

	# Tapered glowing anime wind-needle shader (NO blunt white popsicle rectangles!)
	var sh_streak: Shader = _load_shader("shaders/particle_wind_streak.gdshader")
	var mat: ShaderMaterial = ShaderMaterial.new()
	mat.shader = sh_streak
	var q: QuadMesh = QuadMesh.new()
	q.size = Vector2(0.055, 0.34)
	q.material = mat
	p.draw_pass_1 = q
	p.position = Vector3(0.0, 0.35, 0.0)
	parent.add_child(p)
	_particle_count += 1
	_shader_count += 1

func _spawn_energy_star_particles(parent: Node3D, tex_star: Texture2D) -> void:
	var p: GPUParticles3D = GPUParticles3D.new()
	p.name = "EnergyStarMotes"
	p.amount = 65
	p.lifetime = 2.0
	p.preprocess = 2.0
	p.visibility_aabb = AABB(Vector3(-4, -1, -4), Vector3(8, 7, 8))

	var pm: ParticleProcessMaterial = ParticleProcessMaterial.new()
	pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_RING
	pm.emission_ring_radius = 2.20
	pm.emission_ring_inner_radius = 1.25
	pm.emission_ring_height = 2.8
	pm.emission_ring_axis = Vector3.UP
	pm.direction = Vector3(0.0, 1.0, 0.0)
	pm.spread = 18.0
	pm.initial_velocity_min = 1.0
	pm.initial_velocity_max = 2.4
	pm.gravity = Vector3(0.0, 0.25, 0.0)
	pm.orbit_velocity_min = 0.32
	pm.orbit_velocity_max = 0.65
	pm.scale_min = 0.35
	pm.scale_max = 0.95
	p.process_material = pm

	var q: QuadMesh = QuadMesh.new()
	q.size = Vector2(0.16, 0.16)
	var mat: StandardMaterial3D = StandardMaterial3D.new()
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.billboard_mode = BaseMaterial3D.BILLBOARD_PARTICLES
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.blend_mode = BaseMaterial3D.BLEND_MODE_ADD
	mat.albedo_color = Color(0.88, 0.98, 1.0, 0.95)
	mat.emission_enabled = true
	mat.emission = Color(0.75, 0.96, 1.0)
	mat.emission_energy_multiplier = 3.8
	if tex_star != null:
		mat.albedo_texture = tex_star
	q.material = mat
	p.draw_pass_1 = q
	p.position = Vector3(0.0, 1.4, 0.0)
	parent.add_child(p)
	_particle_count += 1

func _spawn_ground_dust_particles(parent: Node3D, tex_smoke: Texture2D) -> void:
	var p: GPUParticles3D = GPUParticles3D.new()
	p.name = "GroundDustVortex"
	p.amount = 75
	p.lifetime = 2.2
	p.preprocess = 2.2
	p.visibility_aabb = AABB(Vector3(-6, -1, -6), Vector3(12, 6, 12))

	var pm: ParticleProcessMaterial = ParticleProcessMaterial.new()
	pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_RING
	pm.emission_ring_radius = 2.75
	pm.emission_ring_inner_radius = 1.20
	pm.emission_ring_height = 0.25
	pm.emission_ring_axis = Vector3.UP
	pm.direction = Vector3(0.0, 1.0, 0.0)
	pm.spread = 34.0
	pm.initial_velocity_min = 0.45
	pm.initial_velocity_max = 1.25
	pm.gravity = Vector3(0.0, 0.15, 0.0)
	pm.orbit_velocity_min = 0.35
	pm.orbit_velocity_max = 0.65
	pm.radial_accel_min = 0.25
	pm.radial_accel_max = 0.65
	pm.scale_min = 0.85
	pm.scale_max = 1.75
	p.process_material = pm

	# Radial soft-circle billboard cloud shader (ZERO rectangular box edges!)
	var sh_puff: Shader = _load_shader("shaders/particle_dust_puff.gdshader")
	var mat: ShaderMaterial = ShaderMaterial.new()
	mat.shader = sh_puff
	if tex_smoke != null:
		mat.set_shader_parameter("smoke_tex", tex_smoke)
		mat.set_shader_parameter("has_tex", true)
	var q: QuadMesh = QuadMesh.new()
	q.size = Vector2(1.25, 1.25)
	q.material = mat
	p.draw_pass_1 = q
	p.position = Vector3(0.0, 0.25, 0.0)
	parent.add_child(p)
	_particle_count += 1
	_shader_count += 1

func _spawn_debris_rock_particles(parent: Node3D) -> void:
	var p: GPUParticles3D = GPUParticles3D.new()
	p.name = "DebrisRocksParticles"
	p.amount = 28
	p.lifetime = 2.6
	p.preprocess = 2.6
	p.visibility_aabb = AABB(Vector3(-6, -1, -6), Vector3(12, 7, 12))

	var pm: ParticleProcessMaterial = ParticleProcessMaterial.new()
	pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_RING
	pm.emission_ring_radius = 3.25
	pm.emission_ring_inner_radius = 2.05
	pm.emission_ring_height = 0.35
	pm.emission_ring_axis = Vector3.UP
	pm.direction = Vector3(0.0, 1.0, 0.0)
	pm.spread = 20.0
	pm.initial_velocity_min = 0.75
	pm.initial_velocity_max = 1.85
	pm.gravity = Vector3(0.0, -0.35, 0.0)
	pm.orbit_velocity_min = 0.35
	pm.orbit_velocity_max = 0.72
	pm.angular_velocity_min = -180.0
	pm.angular_velocity_max = 180.0
	pm.scale_min = 0.26
	pm.scale_max = 0.68
	p.process_material = pm

	var mesh: Mesh = null
	var rock_glb: Node3D = _load_glb("meshes/VFX_Rock_Debris_02.glb")
	if rock_glb != null:
		var mi: MeshInstance3D = rock_glb.find_child("*", true, false) as MeshInstance3D
		if mi != null and mi.mesh != null:
			mesh = mi.mesh.duplicate()
		rock_glb.queue_free()
	if mesh == null:
		var b: BoxMesh = BoxMesh.new()
		b.size = Vector3(0.11, 0.08, 0.12)
		mesh = b
	# Dark basalt storm rock with crisp cyan edge rim (NO glowing blue ice cubes!)
	var sh_rock: Shader = _load_shader("shaders/particle_debris_rock.gdshader")
	var mat: ShaderMaterial = ShaderMaterial.new()
	mat.shader = sh_rock
	mesh.surface_set_material(0, mat)
	p.draw_pass_1 = mesh
	p.position = Vector3(0.0, 0.18, 0.0)
	parent.add_child(p)
	_particle_count += 1
	_shader_count += 1

func set_front_fade(val: float) -> void:
	front_fade_factor = clampf(val, 0.12, 0.45)
	for m in _fade_materials:
		m.set_shader_parameter("front_fade", front_fade_factor)

func get_layer_names() -> Array[String]:
	return _layer_names

func set_layer_visible(idx: int, vis: bool) -> void:
	if idx >= 0 and idx < _layer_nodes.size():
		_layer_nodes[idx].visible = vis

func is_layer_visible(idx: int) -> bool:
	if idx >= 0 and idx < _layer_nodes.size():
		return _layer_nodes[idx].visible
	return false

func get_vfx_diagnostics() -> Dictionary:
	return {
		"authoredScene": true,
		"layerCount": _layer_nodes.size(),
		"particleSystemCount": _particle_count,
		"shaderMaterialCount": _shader_count,
		"frontFadeFactor": front_fade_factor,
	}

func play() -> void:
	for c in get_children():
		for sub in c.get_children():
			if sub is GPUParticles3D:
				(sub as GPUParticles3D).restart()

func _process(delta: float) -> void:
	_time += delta
	for i in range(_layer_nodes.size()):
		_layer_nodes[i].rotate_y(delta * _spin_speeds[i])
	if _core_light != null:
		_core_light.light_energy = 1.40 + 0.30 * sin(_time * 7.5)
	if _ground_light != null:
		_ground_light.light_energy = 1.50 + 0.35 * cos(_time * 6.0)
"""


def write_text(path, content):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(content)


def build_bundle(out_dir, bundle_res_base, meshes_dir, textures_dir, front_fade=0.32):
    out_abs = os.path.abspath(out_dir)
    os.makedirs(os.path.join(out_abs, "shaders"), exist_ok=True)
    os.makedirs(os.path.join(out_abs, "meshes"), exist_ok=True)
    os.makedirs(os.path.join(out_abs, "textures"), exist_ok=True)

    shaders = {
        "storm_funnel_erosion.gdshader": STORM_FUNNEL_SHADER,
        "wind_ribbon_stylized.gdshader": WIND_RIBBON_SHADER,
        "crescent_blade_hdr.gdshader": CRESCENT_BLADE_SHADER,
        "ground_shockwave.gdshader": GROUND_SHOCKWAVE_SHADER,
        "air_distortion.gdshader": AIR_DISTORTION_SHADER,
        "particle_wind_streak.gdshader": PARTICLE_WIND_STREAK_SHADER,
        "particle_dust_puff.gdshader": PARTICLE_DUST_PUFF_SHADER,
        "particle_debris_rock.gdshader": PARTICLE_DEBRIS_ROCK_SHADER,
    }
    shader_paths = []
    for fn, src in shaders.items():
        p = os.path.join(out_abs, "shaders", fn)
        write_text(p, src)
        shader_paths.append(p.replace("\\", "/"))

    copied_meshes = []
    if meshes_dir and os.path.isdir(meshes_dir):
        for g in sorted(glob.glob(os.path.join(meshes_dir, "*.glb"))):
            dst = os.path.join(out_abs, "meshes", os.path.basename(g))
            shutil.copy2(g, dst)
            copied_meshes.append(os.path.basename(g))

    copied_textures = []
    if textures_dir and os.path.isdir(textures_dir):
        for t in sorted(glob.glob(os.path.join(textures_dir, "*.png"))):
            dst = os.path.join(out_abs, "textures", os.path.basename(t))
            shutil.copy2(t, dst)
            copied_textures.append(os.path.basename(t))

    write_text(os.path.join(out_abs, "vfx_controller.gd"), VFX_CONTROLLER_GD)

    clean_res = bundle_res_base.rstrip("/")
    tscn_content = f"""[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="{clean_res}/vfx_controller.gd" id="1_ctrl"]

[node name="CohesiveVfxRoot" type="Node3D"]
script = ExtResource("1_ctrl")
front_fade_factor = {front_fade:.3f}
bundle_base_res = "{clean_res}"
"""
    tscn_path = os.path.join(out_abs, "vfx_main.tscn")
    write_text(tscn_path, tscn_content)
    return {
        "bundleDir": out_abs.replace("\\", "/"),
        "godotSceneResPath": f"{clean_res}/vfx_main.tscn",
        "shaderFiles": shader_paths,
        "meshesCopied": copied_meshes,
        "texturesCopied": copied_textures,
        "particleSystems": ["WindSparksParticles", "EnergyStarMotes", "GroundDustVortex", "DebrisRocksParticles"],
    }


def main():
    parser = argparse.ArgumentParser(description="Build modern cohesive Godot 4 multi-layer VFX bundle")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    out_dir = cfg["outBundleDir"]
    res_base = cfg.get("bundleResBase") or "res://active_vfx"
    meshes_dir = cfg.get("meshesDir") or ""
    textures_dir = cfg.get("texturesDir") or ""
    front_fade = float(cfg.get("frontFadeFactor") or 0.32)

    rep = build_bundle(out_dir, res_base, meshes_dir, textures_dir, front_fade=front_fade)

    mirror_dirs = cfg.get("mirrorDirs") or []
    for mdir in mirror_dirs:
        if not mdir:
            continue
        m_abs = os.path.abspath(mdir)
        if os.path.normcase(m_abs) == os.path.normcase(os.path.abspath(out_dir)):
            continue
        if os.path.isdir(m_abs):
            shutil.rmtree(m_abs, ignore_errors=True)
        shutil.copytree(out_dir, m_abs)

    if cfg.get("outReportPath"):
        write_text(cfg["outReportPath"], json.dumps(rep, ensure_ascii=False, indent=2))
    print(json.dumps(rep, ensure_ascii=False))


if __name__ == "__main__":
    main()
