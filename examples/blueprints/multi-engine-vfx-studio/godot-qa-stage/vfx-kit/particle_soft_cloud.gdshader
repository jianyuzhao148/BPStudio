shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, unshaded;

// Universal soft radial billboard cloud/mist/smoke particle shader (ZERO square box cutouts!)
uniform sampler2D noise_tex : source_color, repeat_enable;
uniform bool has_tex = false;
uniform vec3 shadow_color : source_color = vec3(0.05, 0.16, 0.26);
uniform vec3 bright_color : source_color = vec3(0.45, 0.85, 1.00);
uniform float emission_strength = 0.95;
uniform float opacity_scale = 0.34;
uniform float scroll_speed = 0.14;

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
		n = texture(noise_tex, UV * 1.15 + vec2(TIME * scroll_speed * 0.7, -TIME * scroll_speed)).r;
	}
	float puff = pow(rad_mask, 1.85) * smoothstep(0.16, 0.88, n);
	vec3 col = mix(shadow_color, bright_color, puff);
	ALBEDO = col;
	EMISSION = col * emission_strength;
	ALPHA = clamp(puff * opacity_scale, 0.0, 0.42);
}
