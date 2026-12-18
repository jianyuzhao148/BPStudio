shader_type spatial;
render_mode blend_add, depth_draw_never, cull_disabled, unshaded;

// Universal velocity-aligned tapered glowing energy streak/spark needle (ZERO blunt white sticks!)
uniform vec3 outer_color : source_color = vec3(0.24, 0.88, 1.00);
uniform vec3 core_color : source_color = vec3(0.98, 1.00, 0.92);
uniform float emission_strength = 3.4;

void fragment() {
	float x_fade = exp(-pow((UV.x - 0.5) / 0.15, 2.0));
	float y_taper = smoothstep(0.02, 0.34, UV.y) * (1.0 - smoothstep(0.66, 0.98, UV.y));
	float core = x_fade * y_taper;
	vec3 col = mix(outer_color, core_color, smoothstep(0.32, 0.88, core));
	ALBEDO = col;
	EMISSION = col * emission_strength * core;
	ALPHA = clamp(core * 0.94, 0.0, 0.96);
}
