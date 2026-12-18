shader_type spatial;
uniform sampler2D grain : repeat_enable, filter_linear_mipmap;
varying vec3 p;
void vertex() {
	p = (MODEL_MATRIX*vec4(VERTEX,1.0)).xyz;
}
void fragment() {
	float dist = length(p.xz);
	float radius = 1.0 - smoothstep(1.5,10.0,dist);
	float stone = texture(grain,p.xz*vec2(0.47,0.84)).r;
	float vein = texture(grain,p.xz*vec2(2.14,3.81)).g;
	ALBEDO = vec3(0.009,0.018,0.039)*(0.63+0.34*stone+0.18*vein)*radius;
	// Fade the distant floor into the dark ACES background before the mesh edge.
	EMISSION = vec3(0.002428,0.004777,0.01229)*(1.0-radius)*(1.0-smoothstep(6.0,13.0,dist));
	NORMAL = normalize(NORMAL + vec3(dFdx(stone),0.0,dFdy(stone))*0.17);
	SPECULAR = 0.23*radius;
	ROUGHNESS = 0.43+0.16*vein;
}
