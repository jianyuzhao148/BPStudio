shader_type spatial;
render_mode cull_back;

// Universal dark faceted debris/shard particle shader with crisp HDR Fresnel edge rim
uniform vec3 base_color : source_color = vec3(0.09, 0.11, 0.15);
uniform vec3 rim_color : source_color = vec3(0.28, 0.84, 1.00);
uniform float rim_power = 2.8;
uniform float rim_energy = 0.85;

void fragment() {
	float fres = pow(1.0 - clamp(dot(normalize(NORMAL), normalize(VIEW)), 0.0, 1.0), rim_power);
	ALBEDO = base_color;
	ROUGHNESS = 0.82;
	METALLIC = 0.15;
	EMISSION = rim_color * fres * rim_energy;
}
