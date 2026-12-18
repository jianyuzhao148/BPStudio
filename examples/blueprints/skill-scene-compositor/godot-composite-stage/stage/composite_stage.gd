extends Node

var _manifest_path: String = ""
var _cam_preset: String = "hero_front"
var _interactive: bool = false
var _metrics_out: String = ""
var _phase_override: float = -1.0

var _layer_nodes: Array[Node3D] = []
var _layer_names: Array[String] = []
var _cohesive_controller: Node = null
var _char_anim: AnimationPlayer = null
var _char_loaded: bool = false
var _authored_scene_count: int = 0
var _fallback_layer_count: int = 0
var _particle_system_count: int = 0
var _shader_material_count: int = 0
var _frame_count: int = 0
var _peak_draw_calls: int = 0
var _peak_primitives: int = 0
var _rig: Skeleton3D
var _weapon_attach: BoneAttachment3D = null
var _weapon_offset: Node3D = null
var _weapon_node: Node3D = null
var _weapon_cfg: Dictionary = {}
var _weapon_socket_current: String = ""
var _weapon_loaded: bool = false
var _weapon_socket_nodes: Dictionary = {}
var _contract: Dictionary = {}
var _sync := false
var _clock := 0.0
var _duration := 0.0
var _start_draw := -1
var _hold_pose: Dictionary = {}
var _hold_start := INF
var _hold_end := INF
var _mount_error := ""

var _yaw: float = 0.0
var _pitch: float = 0.16
var _dist: float = 7.2
var _target: Vector3 = Vector3(0.0, 2.1, 0.0)
var _char_height_m: float = 1.70
var _char_scale: float = 1.0
var _dragging: bool = false
var _cam_order: Array[String] = ["hero_front", "hero_34", "side", "low_angle", "top_down"]

func _ready() -> void:
	for raw in OS.get_cmdline_user_args():
		if raw.begins_with("--manifest="):
			_manifest_path = raw.substr("--manifest=".length())
		elif raw.begins_with("--cam="):
			_cam_preset = raw.substr("--cam=".length()).to_lower()
		elif raw == "--interactive":
			_interactive = true
		elif raw.begins_with("--metrics="):
			_metrics_out = raw.substr("--metrics=".length())
		elif raw.begins_with("--phase="):
			_phase_override = float(raw.substr("--phase=".length()))

	$HUD.visible = _interactive
	_load_manifest_and_mount()
	if not _mount_error.is_empty():
		return
	_apply_camera_preset(_cam_preset)
	_refresh_hud()

func _fail_mount(reason: String) -> void:
	_mount_error = reason
	push_error(reason)
	set_process(false)
	$Stage3D.visible = false
	get_tree().quit(1)

func _load_manifest_and_mount() -> void:
	var path: String = _manifest_path
	if path == "" and FileAccess.file_exists("res://active_composite/composite-manifest.json"):
		path = ProjectSettings.globalize_path("res://active_composite/composite-manifest.json")
	# An embedded host may instantiate an empty stage before explicit mounting.
	if path == "" and not _interactive and _metrics_out == "":
		return
	if path == "" or not FileAccess.file_exists(path):
		_fail_mount("Missing composite manifest: " + path)
		return
	var txt: String = FileAccess.get_file_as_string(path)
	var parsed: Variant = JSON.parse_string(txt)
	if not (parsed is Dictionary):
		_fail_mount("Invalid composite manifest: " + path)
		return
	var data: Dictionary = parsed as Dictionary
	_contract = data.get("sceneContract", {})
	var char_info: Dictionary = data.get("character", {}) as Dictionary
	var timing: Dictionary = _contract.get("timing", {})
	_sync = (_contract.get("integration", {}).get("singleCohesiveBuild", false)
			and not timing.get("loop", true) and _contract.get("character", {}).get("footPlantRequired", false))
	if _sync:
		_duration = float(timing.get("totalSec", 0.0))
		if _duration <= 0.0 or data.get("vfxLayers", []).size() != 1:
			_sync = false
		else:
			var hold: Dictionary = timing.get("hitStop", {}) as Dictionary
			if bool(hold.get("primarySkeletonFrozen", false)):
				_hold_start = float(hold.get("startSec", INF))
				_hold_end = float(hold.get("endSec", INF))
			_configure_look(data)
	var char_glb: String = str(char_info.get("glbPath", ""))
	var elev: float = float(char_info.get("levitationHeightM", 0.0))
	var mount_offset: float = float(char_info.get("mountElevationOffsetM", 0.0))
	if _sync:
		var contract_char: Dictionary = _contract.get("character", {}) as Dictionary
		if contract_char.has("levitationHeightM"):
			elev = float(contract_char.get("levitationHeightM", elev))
	var source_action := ""
	var loaded_char_node: Node = null
	if char_glb != "" and FileAccess.file_exists(char_glb):
		var gltf: GLTFDocument = GLTFDocument.new()
		var state: GLTFState = GLTFState.new()
		if gltf.append_from_file(char_glb, state) == OK:
			if _sync:
				source_action = _full_source_action(state.json)
			var char_node: Node = gltf.generate_scene(state)
			if char_node is Node3D:
				(char_node as Node3D).position = Vector3(0.0, mount_offset, 0.0)
			$Stage3D/CharacterMount.add_child(char_node)
			loaded_char_node = char_node
			_char_loaded = true
			_char_anim = char_node.find_child("AnimationPlayer", true, false) as AnimationPlayer
			var found_rigs: Array[Node] = $Stage3D/CharacterMount.find_children("*", "Skeleton3D", true, false)
			if not found_rigs.is_empty() and found_rigs[0] is Skeleton3D:
				_rig = found_rigs[0] as Skeleton3D
			if not _sync:
				_play_character_anim()
	_measure_character_height(loaded_char_node, char_info)
	_target = Vector3(0.0, (1.18 * _char_scale) if elev < 0.3 else (elev + 0.65 * _char_scale), 0.0)
	if _sync:
		if not _prepare_action(char_info, source_action):
			# Graceful fallback for timed skills whose animation clip name/length isn't a single strict sync track
			_sync = false
			_play_character_anim()
		else:
			var contract_cam: Dictionary = _contract.get("camera", {}) as Dictionary
			if contract_cam.has("targetHeightM"):
				_target.y = float(contract_cam.get("targetHeightM", _target.y))
			if contract_cam.has("verticalFovDeg"):
				$Stage3D/Camera3D.fov = float(contract_cam.get("verticalFovDeg", $Stage3D/Camera3D.fov))

	_mount_weapon(data)

	var layers: Array = data.get("vfxLayers", []) as Array
	for item in layers:
		if not (item is Dictionary):
			continue
		var ldict: Dictionary = item as Dictionary
		var lname: String = str(ldict.get("name", ldict.get("id", "Layer")))
		var scene_res: String = str(ldict.get("godotSceneResPath", ""))
		var mesh_glb: String = str(ldict.get("meshGlbPath", ""))
		var front_fade: float = float(ldict.get("frontFadeFactor", 0.35))

		var holder: Node3D = Node3D.new()
		holder.name = "Mount_%d" % (_layer_nodes.size() + 1)
		$Stage3D/VfxLayers.add_child(holder)

		var loaded_authored: bool = false
		if scene_res != "" and ResourceLoader.exists(scene_res):
			var packed: Resource = load(scene_res)
			if packed is PackedScene:
				var inst: Node = (packed as PackedScene).instantiate()
				holder.add_child(inst)
				if _sync:
					var has_full_sync: bool = (inst.has_method("bind_skeleton") and inst.has_method("play") and inst.has_method("set_timeline_phase") and _rig != null)
					if has_full_sync:
						inst.set_process_unhandled_key_input(false)
						inst.call("bind_skeleton", _rig)
					else:
						# Soft sync fallback for generic actor-agnostic VFX bundles
						_sync = false
						if inst.has_method("bind_skeleton") and _rig != null:
							inst.call("bind_skeleton", _rig)
						elif inst.has_method("bind_character") and _rig != null:
							inst.call("bind_character", _rig)
				if inst.has_method("set_front_fade"):
					inst.call("set_front_fade", front_fade)
				if _weapon_loaded and inst.has_method("bind_weapon_stage"):
					inst.call("bind_weapon_stage", self)
				if not _sync and inst.has_method("play"):
					inst.call("play")
				if not _sync and _phase_override >= 0.0 and inst.has_method("set_timeline_phase"):
					inst.call("set_timeline_phase", _phase_override)
				loaded_authored = true
				_authored_scene_count += 1
				# Support cohesive multi-layer scene exposing all 5 layers to [1-5] hotkeys
				if inst.has_method("get_layer_names") and inst.has_method("set_layer_visible"):
					_cohesive_controller = inst
					var sub_names: Variant = inst.call("get_layer_names")
					if sub_names is Array:
						for sn in sub_names:
							_layer_names.append(str(sn))
				else:
					_layer_nodes.append(holder)
					_layer_names.append(lname)
				if inst.has_method("get_vfx_diagnostics"):
					var diag: Variant = inst.call("get_vfx_diagnostics")
					if diag is Dictionary:
						_particle_system_count += int((diag as Dictionary).get("particleSystemCount", 0))
						_shader_material_count += int((diag as Dictionary).get("shaderMaterialCount", 0))
						if _sync and (diag as Dictionary).has("bindingValid") and not bool((diag as Dictionary).get("bindingValid", true)):
							_fail_mount("Invalid rig binding: " + str((diag as Dictionary).get("blockingErrors", [])))
							return
				else:
					_count_runtime_features(inst)

		if not loaded_authored:
			if _sync:
				_fail_mount("Missing authored layer: " + scene_res)
				return
			# Explicit fallback tracking (never silently hide dropped authored scenes!)
			_fallback_layer_count += 1
			_layer_nodes.append(holder)
			_layer_names.append(lname + " [FALLBACK]")
			if mesh_glb != "" and FileAccess.file_exists(mesh_glb):
				var gltf_vfx: GLTFDocument = GLTFDocument.new()
				var st_vfx: GLTFState = GLTFState.new()
				if gltf_vfx.append_from_file(mesh_glb, st_vfx) == OK:
					var vnode: Node = gltf_vfx.generate_scene(st_vfx)
					holder.add_child(vnode)
					var fb_mat: StandardMaterial3D = StandardMaterial3D.new()
					fb_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
					fb_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
					fb_mat.albedo_color = Color(0.85, 0.25, 0.25, 0.30)
					_apply_fallback_mat(vnode, fb_mat)
	if _sync:
		var integ: Dictionary = _contract.get("integration", {}) as Dictionary
		var expected_indices: Array = integ.get("controllerLayerIndices", []) as Array
		if _cohesive_controller == null:
			_sync = false
		elif not expected_indices.is_empty() and _layer_names.size() != expected_indices.size():
			_sync = false
		else:
			_restart_take()

func _resolve_socket_bone_name(sock_name: String) -> String:
	if _rig == null:
		return ""
	var raw: String = sock_name.strip_edges()
	if raw == "" or raw.to_lower() == "free":
		return ""
	if _rig.find_bone(raw) >= 0:
		return raw
	var low: String = raw.to_lower()
	var aliases: Array[String] = []
	if low == "right_hand" or (low.contains("right") and low.contains("hand")):
		aliases = ["righthand", "hand_r", "r_hand", "bip01_r_hand", "handr"]
	elif low == "left_hand" or (low.contains("left") and low.contains("hand")):
		aliases = ["lefthand", "hand_l", "l_hand", "bip01_l_hand", "handl"]
	elif low == "back_sheath" or low.contains("back") or low.contains("spine2") or low.contains("chest"):
		aliases = ["spine2", "upperchest", "upper_chest", "spine_03", "spine03", "chest", "spine1"]
	elif low == "hip_sheath" or low.contains("hip") or low.contains("pelvis"):
		aliases = ["hips", "pelvis", "hip", "cog"]
	else:
		aliases = ["righthand", "hand_r", "r_hand", "bip01_r_hand", "handr"]
	for i in range(_rig.get_bone_count()):
		var bname: String = String(_rig.get_bone_name(i))
		var norm: String = bname.strip_edges().to_lower()
		for prefix in ["mixamorig:", "mixamorig_", "mixamorig1:", "mixamorig1_", "armature|", "armature_", "def-", "def_", "org-", "mch-"]:
			if norm.begins_with(prefix):
				norm = norm.substr(prefix.length())
		if norm.begins_with("mixamorig") and norm.length() > 9:
			var rest: String = norm.substr(9)
			while rest.length() > 0 and rest.unicode_at(0) >= 48 and rest.unicode_at(0) <= 57:
				rest = rest.substr(1)
			if rest.begins_with(":") or rest.begins_with("_"):
				rest = rest.substr(1)
			if rest != "":
				norm = rest
		norm = norm.replace(".", "_").replace("-", "_").replace(" ", "_")
		var compact: String = norm.replace("_", "")
		for al in aliases:
			if norm == al or compact == al.replace("_", ""):
				return bname
	return ""

func _index_weapon_socket_nodes(node: Node) -> void:
	if node is Node3D:
		var low: String = String(node.name).strip_edges().to_lower()
		if low == "grip" or low == "grip_offhand" or low == "weapon_base" or low == "weapon_tip":
			_weapon_socket_nodes[low] = node as Node3D
	for c in node.get_children():
		_index_weapon_socket_nodes(c)

func _mount_weapon(data: Dictionary) -> void:
	var wvar: Variant = data.get("weapon", {})
	if not (wvar is Dictionary):
		return
	var wcfg: Dictionary = wvar as Dictionary
	if not bool(wcfg.get("enabled", false)):
		return
	_weapon_cfg = wcfg
	var glb_path: String = str(wcfg.get("glbPath", "")).strip_edges()
	var res_path: String = str(wcfg.get("resPath", "")).strip_edges()
	if (glb_path == "" or not FileAccess.file_exists(glb_path)) and res_path != "":
		var glob: String = ProjectSettings.globalize_path(res_path)
		if FileAccess.file_exists(glob):
			glb_path = glob
	if glb_path == "" or not FileAccess.file_exists(glb_path):
		push_warning("Weapon GLB not found, skipping mount: " + str(wcfg.get("glbPath", res_path)))
		return
	var gltf: GLTFDocument = GLTFDocument.new()
	var state: GLTFState = GLTFState.new()
	if gltf.append_from_file(glb_path, state) != OK:
		push_warning("Failed to parse weapon GLB: " + glb_path)
		return
	var gen: Node = gltf.generate_scene(state)
	if not (gen is Node3D):
		return
	# Remove any embedded reference WeaponRoot exported inside the character motion GLB to prevent duplicate overlapping props.
	var mount_root: Node = get_node_or_null("Stage3D/CharacterMount")
	if mount_root != null:
		for old_w in mount_root.find_children("WeaponRoot", "Node3D", true, false):
			if old_w.get_parent() != null:
				old_w.get_parent().remove_child(old_w)
			old_w.free()
	_weapon_node = gen as Node3D
	_weapon_node.name = "WeaponProp"
	_weapon_offset = Node3D.new()
	_weapon_offset.name = "WeaponGripOffset"
	_weapon_offset.add_child(_weapon_node)
	_weapon_socket_nodes.clear()
	_index_weapon_socket_nodes(_weapon_node)
	var init_sock: String = str(wcfg.get("gripSocket", "right_hand")).strip_edges().to_lower()
	_switch_weapon_socket(init_sock if init_sock != "" else "right_hand")
	_weapon_loaded = true
	_update_weapon_socket(0.0)

func _switch_weapon_socket(sock_name: String) -> void:
	if _weapon_offset == null:
		return
	var sock: String = sock_name.strip_edges().to_lower()
	if sock == "":
		sock = "right_hand"
	if sock == _weapon_socket_current and _weapon_offset.get_parent() != null:
		return
	var old_parent: Node = _weapon_offset.get_parent()
	if old_parent != null:
		old_parent.remove_child(_weapon_offset)
	var bname: String = _resolve_socket_bone_name(sock)
	if bname != "" and _rig != null and sock != "free":
		if _weapon_attach == null or not is_instance_valid(_weapon_attach):
			_weapon_attach = BoneAttachment3D.new()
			_weapon_attach.name = "WeaponBoneAttachment"
			_rig.add_child(_weapon_attach)
		_weapon_attach.bone_name = bname
		_weapon_attach.add_child(_weapon_offset)
		_sync_weapon_attachment()
	else:
		$Stage3D/CharacterMount.add_child(_weapon_offset)
	# Apply configured grip offset for hands, or clean sheath offset for back/hip
	if sock == "back_sheath":
		_weapon_offset.position = Vector3(0.0, 0.08, -0.18) * _char_scale
		_weapon_offset.rotation_degrees = Vector3(0.0, 0.0, -35.0)
	elif sock == "hip_sheath":
		_weapon_offset.position = Vector3(0.22, -0.04, 0.04) * _char_scale
		_weapon_offset.rotation_degrees = Vector3(72.0, 0.0, 12.0)
	else:
		var euler_arr: Variant = _weapon_cfg.get("gripOffsetEulerDeg", [90.0, 0.0, 0.0])
		if euler_arr is Array and (euler_arr as Array).size() >= 3:
			var ea: Array = euler_arr as Array
			_weapon_offset.rotation_degrees = Vector3(float(ea[0]), float(ea[1]), float(ea[2]))
		else:
			_weapon_offset.rotation_degrees = Vector3(90.0, 0.0, 0.0)
		var pos_arr: Variant = _weapon_cfg.get("gripOffsetPosM", [0.0, 0.0, 0.0])
		if pos_arr is Array and (pos_arr as Array).size() >= 3:
			var pa: Array = pos_arr as Array
			_weapon_offset.position = Vector3(float(pa[0]), float(pa[1]), float(pa[2]))
		else:
			_weapon_offset.position = Vector3.ZERO
	_weapon_socket_current = sock

func _update_weapon_socket(seconds: float) -> void:
	if not _weapon_loaded:
		return
	var ev_var: Variant = _weapon_cfg.get("socketEvents", [])
	if not (ev_var is Array):
		return
	var events: Array = ev_var as Array
	if events.is_empty():
		return
	var dur: float = _duration
	if dur <= 0.0 and _char_anim != null and _char_anim.current_animation != "":
		dur = _char_anim.current_animation_length
	var chosen: String = str(_weapon_cfg.get("gripSocket", "right_hand"))
	for item in events:
		if not (item is Dictionary):
			continue
		var ev: Dictionary = item as Dictionary
		var ev_sec: float = 0.0
		if ev.has("timeSec"):
			ev_sec = float(ev.get("timeSec", 0.0))
		elif ev.has("t") and dur > 0.0:
			ev_sec = float(ev.get("t", 0.0)) * dur
		if ev_sec <= seconds + 0.001:
			chosen = str(ev.get("socket", chosen))
	_switch_weapon_socket(chosen)

func _sync_weapon_attachment() -> void:
	if _weapon_attach == null or not is_instance_valid(_weapon_attach) or _rig == null:
		return
	var bidx: int = _weapon_attach.bone_idx
	if bidx < 0 and _weapon_attach.bone_name != "":
		bidx = _rig.find_bone(_weapon_attach.bone_name)
	if bidx >= 0:
		_weapon_attach.transform = _rig.get_bone_global_pose(bidx)
		_weapon_attach.force_update_transform()

func get_weapon_sockets() -> Dictionary:
	if not _weapon_loaded or _weapon_offset == null:
		return {}
	_sync_weapon_attachment()
	var out: Dictionary = {"activeSocket": _weapon_socket_current}
	var fallback_map: Variant = _weapon_cfg.get("sockets", {})
	var fb_dict: Dictionary = fallback_map as Dictionary if fallback_map is Dictionary else {}
	for key in ["grip", "grip_offhand", "weapon_base", "weapon_tip"]:
		if _weapon_socket_nodes.has(key):
			var sn: Node3D = _weapon_socket_nodes[key] as Node3D
			if is_instance_valid(sn) and sn.is_inside_tree():
				out[key] = sn.global_position
				continue
		if fb_dict.has(key):
			var arr: Variant = fb_dict.get(key)
			if arr is Array and (arr as Array).size() >= 3 and _weapon_offset.is_inside_tree():
				var a: Array = arr as Array
				out[key] = _weapon_offset.to_global(Vector3(float(a[0]), float(a[1]), float(a[2])))
	return out

func _configure_look(data: Dictionary) -> bool:
	var layers: Array = data.get("vfxLayers", []) as Array
	if layers.is_empty() or not (layers[0] is Dictionary):
		return true
	var layer: Dictionary = layers[0] as Dictionary
	var directory: String = str(layer.get("godotSceneResPath", "")).get_base_dir()
	var env: Environment = null
	var env_candidates: Array[String] = []
	var explicit_env: String = str(layer.get("environment", "")).strip_edges()
	if not explicit_env.is_empty():
		env_candidates.append(explicit_env)
	if not directory.is_empty():
		env_candidates.append(directory.path_join("stage_environment.tres"))
		env_candidates.append(directory.path_join("environment.tres"))
		env_candidates.append(directory.path_join("awakening_environment.tres"))
	for cand in env_candidates:
		if ResourceLoader.exists(cand):
			var loaded_env: Resource = load(cand)
			if loaded_env is Environment:
				env = loaded_env as Environment
				break
	if env != null:
		$Stage3D/WorldEnvironment.environment = env
	elif $Stage3D/WorldEnvironment.environment != null:
		$Stage3D/WorldEnvironment.environment.tonemap_mode = Environment.TONE_MAPPER_ACES
		$Stage3D/WorldEnvironment.environment.glow_enabled = true

	var grain_path: String = str(layer.get("floorNoise", "")).strip_edges()
	if grain_path.is_empty() and not directory.is_empty():
		var fallback_grain: String = directory.path_join("textures/tex_dissolve_noise.png")
		if ResourceLoader.exists(fallback_grain):
			grain_path = fallback_grain
	if not grain_path.is_empty() and ResourceLoader.exists(grain_path) and ResourceLoader.exists("res://stage/floor.gdshader"):
		var grain: Texture2D = load(grain_path) as Texture2D
		var floor_shader: Shader = load("res://stage/floor.gdshader") as Shader
		if grain != null and floor_shader != null:
			var surface := ShaderMaterial.new()
			surface.shader = floor_shader
			surface.set_shader_parameter("grain", grain)
			$Stage3D/ReferenceFloor.material_override = surface

	var readability: Dictionary = data.get("readability", {}) as Dictionary
	if readability.has("rimLightIntensity") and has_node("Stage3D/StormRimLight"):
		$Stage3D/StormRimLight.light_energy = float(readability.get("rimLightIntensity", 2.6))
	get_viewport().msaa_3d = Viewport.MSAA_DISABLED
	get_viewport().screen_space_aa = Viewport.SCREEN_SPACE_AA_FXAA
	return true

func _full_source_action(doc: Dictionary) -> String:
	# A partial clip can have a full imported length due to initial key padding.
	var exact: Array[String] = []
	var near: Array[String] = []
	for clip in doc.get("animations", []):
		for sampler in clip.samplers:
			var keys: Dictionary = doc.accessors[int(sampler.input)]
			if keys.count >= 3 and keys.min[0] <= 0.001:
				var diff: float = absf(keys.max[0] - _duration)
				if diff < 0.001:
					exact.append(clip.name)
					break
				if diff < 0.05:
					near.append(clip.name)
					break
	var names: Array[String] = exact if not exact.is_empty() else near
	return names[0] if names.size() == 1 else ""

func _prepare_action(info: Dictionary, action: String) -> bool:
	var rigs := $Stage3D/CharacterMount.find_children("*", "Skeleton3D", true, false)
	if info.get("fullAction", action) != action:
		return false
	if rigs.size() != 1 or _char_anim == null or action.is_empty() or not _char_anim.has_animation(action):
		return false
	_rig = rigs[0]
	var clip := _char_anim.get_animation(action)
	if absf(clip.length - _duration) > 0.05:
		return false
	clip.loop_mode = Animation.LOOP_NONE
	_char_anim.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
	_char_anim.play(action)
	if _hold_start < _hold_end:
		_char_anim.seek(_hold_start, true)
		for i in _rig.get_bone_count():
			var label := String(_rig.get_bone_name(i)).to_lower()
			var secondary := false
			for token in ["hair", "skirt", "ribbon", "star", "tassel", "frostdrop"]:
				if label.contains(token):
					secondary = true
					break
			if not secondary:
				_hold_pose[i] = _rig.get_bone_pose(i)
	_char_anim.seek(0.0, true)
	return true

func _restart_take() -> void:
	_start_draw = Engine.get_frames_drawn()
	_char_anim.seek(0.0, true)
	_sync_weapon_attachment()
	_cohesive_controller.call("play")
	sample_time(maxf(_phase_override, 0.0) * _duration)

func sample_time(seconds: float) -> void:
	_clock = clampf(seconds, 0.0, _duration)
	# Match the controller's boundary tolerance when deltas accumulate roundoff.
	for boundary: float in [_hold_start, _hold_end, _duration]:
		if absf(_clock - boundary) < 0.00000001:
			_clock = boundary
	sample_pose(_clock)
	_update_weapon_socket(_clock)
	_cohesive_controller.call("set_timeline_phase", _clock / _duration)

func sample_pose(seconds: float) -> void:
	_char_anim.seek(seconds, true)
	# Only freeze local primary poses. Accessory keys keep their own inertial motion.
	if seconds >= _hold_start and seconds < _hold_end:
		for i in _hold_pose:
			_rig.set_bone_pose(i, _hold_pose[i])
	_sync_weapon_attachment()

func _count_runtime_features(node: Node) -> void:
	if node is GPUParticles3D or node is CPUParticles3D:
		_particle_system_count += 1
	elif node is MeshInstance3D:
		var mi: MeshInstance3D = node as MeshInstance3D
		if mi.material_override is ShaderMaterial:
			_shader_material_count += 1
	for c in node.get_children():
		_count_runtime_features(c)

func _apply_fallback_mat(node: Node, mat: Material) -> void:
	if node is MeshInstance3D:
		(node as MeshInstance3D).material_override = mat
	for c in node.get_children():
		_apply_fallback_mat(c, mat)

func _play_character_anim() -> void:
	if _char_anim == null:
		return
	var anims: PackedStringArray = _char_anim.get_animation_list()
	if anims.is_empty():
		return
	var chosen: String = ""
	var best_len: float = -1.0
	for a in anims:
		var low: String = a.to_lower()
		if low.contains("t-pose") or low.contains("rest") or low == "traveler_motion":
			continue
		if low.contains("full") or low.contains("w_pose") or low.contains("loop") or low.contains("skill") or low.contains("receive") or low.contains("summon"):
			chosen = a
			break
		var anim_res: Animation = _char_anim.get_animation(a)
		var alen: float = anim_res.length if anim_res != null else 0.0
		if alen > best_len:
			best_len = alen
			chosen = a
	if chosen == "":
		chosen = anims[0]
	var target_anim: Animation = _char_anim.get_animation(chosen)
	if target_anim != null:
		target_anim.loop_mode = Animation.LOOP_LINEAR
	_char_anim.play(chosen)
	if _phase_override >= 0.0 and target_anim != null and target_anim.length > 0.01:
		_char_anim.seek(clampf(_phase_override, 0.0, 0.99) * target_anim.length, true)

func _measure_character_height(char_node: Node, char_info: Dictionary) -> void:
	var explicit_h: float = float(char_info.get("heightM", 0.0))
	if explicit_h <= 0.1 and _contract.has("character") and _contract["character"] is Dictionary:
		explicit_h = float((_contract["character"] as Dictionary).get("heightM", 0.0))
	if explicit_h > 0.1:
		_char_height_m = explicit_h
		_char_scale = clampf(_char_height_m / 1.70, 0.25, 2.2)
		return
	var min_y: float = INF
	var max_y: float = -INF
	if char_node != null:
		for n in char_node.find_children("*", "MeshInstance3D", true, false):
			var nl: String = String(n.name).to_lower()
			if nl.begins_with("weapon") or nl == "icosphere" or nl.begins_with("icosphere."):
				continue
			var mi: MeshInstance3D = n as MeshInstance3D
			var aabb: AABB = mi.get_aabb()
			if aabb.size.length_squared() < 1e-8:
				continue
			for i in 8:
				var corner: Vector3 = mi.global_transform * aabb.get_endpoint(i)
				min_y = minf(min_y, corner.y)
				max_y = maxf(max_y, corner.y)
	if is_finite(min_y) and is_finite(max_y) and (max_y - min_y) > 0.1:
		_char_height_m = max_y - min_y
	elif str(char_info.get("bodyProportion", "")).to_lower() == "chibi":
		_char_height_m = 1.00
	else:
		_char_height_m = 1.70
	_char_scale = clampf(_char_height_m / 1.70, 0.25, 2.2)

func _apply_camera_preset(preset: String) -> void:
	_cam_preset = preset
	var cam_scale: float = clampf(_char_scale, 0.52, 1.8)
	if _sync:
		var camera: Dictionary = _contract.get("camera", {}) as Dictionary
		_dist = float(camera.get("distanceM", 6.8 * cam_scale))
		var yaw_34: float = float(camera.get("threeQuarterYawDeg", 32.0))
		var front_pitch: float = float(camera.get("frontPitchDeg", 10.0))
		_yaw = deg_to_rad(float({"hero_34": yaw_34, "side": 90.0, "low_angle": -22.0}.get(preset, 0.0)))
		_pitch = deg_to_rad(float({"side": 5.0, "low_angle": -8.0, "top_down": 89.9}.get(preset, front_pitch)))
	elif preset == "hero_34":
		_yaw = 0.58
		_pitch = 0.22
		_dist = 7.4 * cam_scale
	elif preset == "side":
		_yaw = 1.57
		_pitch = 0.14
		_dist = 7.2 * cam_scale
	elif preset == "low_angle":
		_yaw = 0.22
		_pitch = -0.08
		_dist = 6.8 * cam_scale
	elif preset == "top_down":
		_yaw = 0.0
		_pitch = 1.15
		_dist = 8.8 * cam_scale
	else:
		_yaw = 0.0
		_pitch = 0.16
		_dist = 7.2 * cam_scale
	_update_orbit_camera()

func _update_orbit_camera() -> void:
	var cam: Camera3D = $Stage3D/Camera3D
	var cp: float = cos(_pitch)
	var pos: Vector3 = _target + Vector3(sin(_yaw) * cp * _dist, sin(_pitch) * _dist, cos(_yaw) * cp * _dist)
	cam.position = pos
	cam.look_at(_target, Vector3.UP)

func _toggle_layer(idx: int) -> void:
	if _cohesive_controller != null and _cohesive_controller.has_method("set_layer_visible") and _cohesive_controller.has_method("is_layer_visible"):
		var cur: bool = bool(_cohesive_controller.call("is_layer_visible", idx))
		_cohesive_controller.call("set_layer_visible", idx, not cur)
	elif idx < _layer_nodes.size():
		_layer_nodes[idx].visible = not _layer_nodes[idx].visible

func _is_layer_on(idx: int) -> bool:
	if _cohesive_controller != null and _cohesive_controller.has_method("is_layer_visible"):
		return bool(_cohesive_controller.call("is_layer_visible", idx))
	if idx < _layer_nodes.size():
		return _layer_nodes[idx].visible
	return false

func _refresh_hud() -> void:
	if not _interactive:
		return
	var flags: Array[String] = []
	for i in range(_layer_names.size()):
		var mark: String = "ON" if _is_layer_on(i) else "OFF"
		flags.append("[%d:%s=%s]" % [i + 1, _layer_names[i], mark])
	$HUD/HintLabel.text = "机位 %s    [1-5 开关层] [C 审查机位] [R 正面] [Space 重播]\n%s" % [_cam_preset, " ".join(flags)]

func _unhandled_input(event: InputEvent) -> void:
	if not _interactive:
		return
	if event is InputEventKey:
		var kev: InputEventKey = event as InputEventKey
		if kev.pressed and not kev.echo:
			if kev.keycode >= KEY_1 and kev.keycode <= KEY_9:
				var idx: int = int(kev.keycode - KEY_1)
				if idx < _layer_names.size():
					_toggle_layer(idx)
					get_viewport().set_input_as_handled()
					_refresh_hud()
			elif kev.keycode == KEY_C:
				var cur: int = _cam_order.find(_cam_preset)
				_apply_camera_preset(_cam_order[(cur + 1) % _cam_order.size()])
				_refresh_hud()
			elif kev.keycode == KEY_SPACE:
				if _sync:
					_restart_take()
					return
				_play_character_anim()
				if _cohesive_controller != null and _cohesive_controller.has_method("play"):
					_cohesive_controller.call("play")
			elif kev.keycode == KEY_R:
				_apply_camera_preset("hero_front")
				_refresh_hud()
			elif kev.keycode == KEY_ESCAPE:
				get_tree().quit()
	elif _sync and bool((_contract.get("camera", {}) as Dictionary).get("locked", false)):
		return
	elif event is InputEventMouseButton:
		var mb: InputEventMouseButton = event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_LEFT:
			_dragging = mb.pressed
		elif mb.button_index == MOUSE_BUTTON_WHEEL_UP and mb.pressed:
			_dist = clampf(_dist - 0.5, 1.2, 16.0)
			_update_orbit_camera()
		elif mb.button_index == MOUSE_BUTTON_WHEEL_DOWN and mb.pressed:
			_dist = clampf(_dist + 0.5, 1.2, 16.0)
			_update_orbit_camera()
	elif event is InputEventMouseMotion and _dragging:
		var mm: InputEventMouseMotion = event as InputEventMouseMotion
		_yaw -= mm.relative.x * 0.0075
		_pitch = clampf(_pitch + mm.relative.y * 0.006, -0.25, 1.35)
		_update_orbit_camera()

func _process(delta: float) -> void:
	_frame_count += 1
	if _sync and _phase_override < 0.0 and _clock < _duration and Engine.get_frames_drawn() != _start_draw:
		sample_time(_clock + delta)
	elif not _sync and _weapon_loaded and _char_anim != null and _char_anim.is_playing():
		_update_weapon_socket(_char_anim.current_animation_position)
	for i in range(_layer_nodes.size()):
		if _layer_nodes[i].get_child_count() > 0:
			var first_child: Node = _layer_nodes[i].get_child(0)
			if not first_child.has_method("play"):
				_layer_nodes[i].rotate_y(delta * (1.2 + float(i) * 0.45))
	var dc: int = int(Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME))
	var prim: int = int(Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME))
	if dc > _peak_draw_calls:
		_peak_draw_calls = dc
	if prim > _peak_primitives:
		_peak_primitives = prim
	if _metrics_out != "" and (_frame_count == 15 or _frame_count == 45):
		_dump_metrics()

func _exit_tree() -> void:
	if _metrics_out != "":
		_dump_metrics()

func _dump_metrics() -> void:
	var data: Dictionary = {
		"mountError": _mount_error,
		"action": _char_anim.assigned_animation if is_instance_valid(_char_anim) else "",
		"timelineSec": _clock,
		"characterLoaded": _char_loaded,
		"weaponLoaded": _weapon_loaded,
		"weaponSocket": _weapon_socket_current,
		"weaponSocketsFound": _weapon_socket_nodes.size(),
		"vfxLayerCount": _layer_names.size(),
		"layerNames": _layer_names,
		"authoredSceneCount": _authored_scene_count,
		"fallbackLayerCount": _fallback_layer_count,
		"fallbackUsed": _fallback_layer_count > 0,
		"particleSystemCount": _particle_system_count,
		"shaderMaterialCount": _shader_material_count,
		"cameraPreset": _cam_preset,
		"framesSampled": _frame_count,
		"peakDrawCalls": _peak_draw_calls,
		"peakPrimitives": _peak_primitives,
	}
	var f: FileAccess = FileAccess.open(_metrics_out, FileAccess.WRITE)
	if f != null:
		f.store_string(JSON.stringify(data, "  "))
		f.close()
