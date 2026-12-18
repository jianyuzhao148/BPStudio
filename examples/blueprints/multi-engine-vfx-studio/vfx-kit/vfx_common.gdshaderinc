// Universal Godot 4 VFX Shader Include Library (skill-agnostic, reusable across any 3D/2D VFX)
// Usage in any .gdshader: #include "res://vfx-kit/vfx_common.gdshaderinc"

// Softly attenuates alpha only in the front corridor between camera and character center (0, y, 0),
// keeping hero silhouette & facial expression crisp WITHOUT dimming the rest of the VFX!
float vfx_front_eye_fade(vec3 world_pos, vec3 cam_pos, float min_fade) {
	vec2 to_cam = normalize(cam_pos.xz + vec2(0.0001));
	vec2 to_frag = normalize(world_pos.xz + vec2(0.0001));
	float align = dot(to_cam, to_frag);
	return mix(1.0, clamp(min_fade, 0.08, 0.45), smoothstep(0.12, 0.72, align));
}

// 3-stop stylized color ramp (dark shadow -> saturated midtone -> incandescent HDR core)
vec3 vfx_tri_ramp(float v, vec3 shadow_col, vec3 mid_col, vec3 core_col) {
	float vc = clamp(v, 0.0, 1.0);
	vec3 c = mix(shadow_col, mid_col, smoothstep(0.06, 0.54, vc));
	return mix(c, core_col, smoothstep(0.54, 0.94, vc));
}

// Clean silhouette Fresnel rim factor (returns 0 at center facing camera, 1 at grazing edge)
float vfx_fresnel(vec3 n_view, vec3 v_dir, float power_val) {
	return pow(1.0 - clamp(abs(dot(normalize(n_view), normalize(v_dir))), 0.0, 1.0), max(power_val, 0.5));
}

// Guaranteed zero-border radial soft mask for billboard clouds/dust/halos (prevents rectangular quad edges!)
float vfx_radial_soft_mask(vec2 uv, float outer_r, float inner_r) {
	float d = length(uv - vec2(0.5)) * 2.0;
	return smoothstep(outer_r, inner_r, d);
}
