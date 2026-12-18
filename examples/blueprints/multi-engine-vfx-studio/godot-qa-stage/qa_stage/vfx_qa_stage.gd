extends Node

var _metrics_out: String = ""
var _vfx_root: Node = null
var _frame_count: int = 0
var _peak_draw_calls: int = 0
var _peak_primitives: int = 0

var _interactive: bool = false
var _auto_loop_timer: float = 0.0
var _loop_interval: float = 5.2
var _dragging: bool = false
var _yaw: float = 0.0
var _pitch: float = 0.24
var _dist: float = 7.4
var _target: Vector3 = Vector3(0.0, 1.55, 0.0)

func _ready() -> void:
	var vfx_path: String = "res://active_vfx/vfx_main.tscn"
	var dim: String = "3d"
	var cam_mode: String = "default"
	var char_glb_path: String = ""
	var char_elev: float = 0.0
	var weapon_glb_path: String = ""
	var weapon_socket: String = "right_hand"
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--vfx="):
			vfx_path = arg.substr(6)
		elif arg.begins_with("--dim="):
			dim = arg.substr(6).to_lower()
		elif arg.begins_with("--metrics="):
			_metrics_out = arg.substr(10)
		elif arg.begins_with("--cam="):
			cam_mode = arg.substr(6).to_lower()
		elif arg.begins_with("--character="):
			char_glb_path = arg.substr(12)
		elif arg.begins_with("--elevation="):
			char_elev = float(arg.substr(12))
		elif arg.begins_with("--weapon="):
			weapon_glb_path = arg.substr(9)
		elif arg.begins_with("--weapon-socket="):
			weapon_socket = arg.substr(16).to_lower()
		elif arg == "--interactive":
			_interactive = true

	var is_2d: bool = dim == "2d"
	$Stage3D.visible = not is_2d
	$Stage2D.visible = is_2d
	$Stage3D/Camera3D.current = not is_2d
	$Stage2D/Camera2D.enabled = is_2d

	if cam_mode == "hero" and not is_2d:
		$Stage3D/VfxMount3D.position = Vector3(0.0, 0.0, 0.0)
		$Stage3D/Camera3D.fov = 44.0
		_update_orbit_camera()

	if _interactive:
		var win: Window = get_window()
		win.title = "BP Studio VFX 实时预览 · [Space 重播] [左键拖拽旋转视角] [滚轮缩放] [R 复位机位]"
		win.unresizable = false
		win.show()
		win.grab_focus()

	var char_node_ref: Node = null
	if not is_2d and char_glb_path != "" and FileAccess.file_exists(char_glb_path):
		var gltf: GLTFDocument = GLTFDocument.new()
		var state: GLTFState = GLTFState.new()
		if gltf.append_from_file(char_glb_path, state) == OK:
			var char_node: Node = gltf.generate_scene(state)
			char_node_ref = char_node
			# Smart framing for both grounded (char_elev == 0) and aerial (char_elev > 0) skills!
			if char_elev > 0.05:
				_target = Vector3(0.0, char_elev + 0.65, 0.0)
				_dist = 7.4
			else:
				_target = Vector3(0.0, 1.35, 0.0)
				_dist = 6.2
			_update_orbit_camera()
			$Stage3D.add_child(char_node)
			var anim: AnimationPlayer = char_node.find_child("AnimationPlayer", true, false) as AnimationPlayer
			if anim != null and not anim.get_animation_list().is_empty():
				var clips: PackedStringArray = anim.get_animation_list()
				var chosen: String = clips[0]
				var best_score: int = -1
				for an in clips:
					var low: String = String(an).to_lower()
					var sc: int = 1
					if low.contains("skill") or low.contains("cast") or low.contains("channel") or low.contains("preview") or low.contains("awaken") or low.contains("dragon"):
						sc = 5
					elif low.contains("w_pose") or low.contains("loop") or low.contains("action") or low.contains("hover"):
						sc = 4
					elif low.contains("tpose") or low.contains("rest") or low.contains("bind"):
						sc = 0
					if sc > best_score:
						best_score = sc
						chosen = String(an)
				var clip_res: Animation = anim.get_animation(chosen)
				if clip_res != null:
					clip_res.loop_mode = Animation.LOOP_LINEAR
				anim.play(chosen)

	if not is_2d and weapon_glb_path != "" and FileAccess.file_exists(weapon_glb_path):
		_mount_preview_weapon(char_node_ref, weapon_glb_path, weapon_socket)

	if ResourceLoader.exists(vfx_path):
		var packed: Resource = load(vfx_path)
		if packed is PackedScene:
			_vfx_root = (packed as PackedScene).instantiate()
			if is_2d:
				$Stage2D/VfxMount2D.add_child(_vfx_root)
			else:
				$Stage3D/VfxMount3D.add_child(_vfx_root)
			if _vfx_root.has_method("play"):
				_vfx_root.call("play")

func _mount_preview_weapon(char_node: Node, glb_path: String, socket_name: String) -> void:
	var gltf: GLTFDocument = GLTFDocument.new()
	var state: GLTFState = GLTFState.new()
	if gltf.append_from_file(glb_path, state) != OK:
		return
	var wnode: Node = gltf.generate_scene(state)
	if not (wnode is Node3D):
		return
	var offset: Node3D = Node3D.new()
	offset.name = "WeaponPreviewOffset"
	offset.rotation_degrees = Vector3(90.0, 0.0, 0.0)
	offset.add_child(wnode)
	if char_node != null:
		var rigs: Array[Node] = char_node.find_children("*", "Skeleton3D", true, false)
		if not rigs.is_empty() and rigs[0] is Skeleton3D:
			var rig: Skeleton3D = rigs[0] as Skeleton3D
			var want_left: bool = socket_name.contains("left")
			var aliases: Array[String] = ["righthand", "hand_r", "r_hand", "bip01_r_hand"]
			if want_left:
				aliases = ["lefthand", "hand_l", "l_hand", "bip01_l_hand"]
			var matched: String = ""
			for i in range(rig.get_bone_count()):
				var bn: String = String(rig.get_bone_name(i))
				var compact: String = bn.to_lower().replace("mixamorig:", "").replace("_", "").replace("-", "").replace(".", "")
				for al in aliases:
					if compact == al.replace("_", ""):
						matched = bn
						break
				if matched != "":
					break
			if matched != "":
				var attach: BoneAttachment3D = BoneAttachment3D.new()
				attach.name = "WeaponPreviewAttach"
				attach.bone_name = matched
				rig.add_child(attach)
				attach.add_child(offset)
				return
	$Stage3D.add_child(offset)

func _update_orbit_camera() -> void:
	var cam: Camera3D = $Stage3D/Camera3D
	var cp: float = cos(_pitch)
	var pos: Vector3 = _target + Vector3(sin(_yaw) * cp * _dist, sin(_pitch) * _dist, cos(_yaw) * cp * _dist)
	cam.position = pos
	cam.look_at(_target, Vector3.UP)

func _unhandled_input(event: InputEvent) -> void:
	if not _interactive:
		return
	if event is InputEventKey:
		var kev: InputEventKey = event as InputEventKey
		if kev.pressed and not kev.echo:
			if kev.keycode == KEY_SPACE:
				_replay_vfx()
			elif kev.keycode == KEY_R:
				_yaw = 0.0
				_pitch = 0.24
				_dist = 7.4
				_update_orbit_camera()
			elif kev.keycode == KEY_ESCAPE:
				get_tree().quit()
	elif event is InputEventMouseButton:
		var mb: InputEventMouseButton = event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_LEFT:
			_dragging = mb.pressed
		elif mb.button_index == MOUSE_BUTTON_WHEEL_UP and mb.pressed:
			_dist = clampf(_dist - 0.55, 2.8, 14.0)
			_update_orbit_camera()
		elif mb.button_index == MOUSE_BUTTON_WHEEL_DOWN and mb.pressed:
			_dist = clampf(_dist + 0.55, 2.8, 14.0)
			_update_orbit_camera()
	elif event is InputEventMouseMotion and _dragging:
		var mm: InputEventMouseMotion = event as InputEventMouseMotion
		_yaw -= mm.relative.x * 0.0075
		_pitch = clampf(_pitch + mm.relative.y * 0.006, 0.02, 1.25)
		_update_orbit_camera()

func _replay_vfx() -> void:
	_auto_loop_timer = 0.0
	if _vfx_root != null and _vfx_root.has_method("play"):
		_vfx_root.call("play")

func _process(delta: float) -> void:
	_frame_count += 1
	if _interactive:
		_auto_loop_timer += delta
		if _auto_loop_timer >= _loop_interval:
			_replay_vfx()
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
	var particles_total: int = 0
	var shader_materials: int = 0
	var queue: Array[Node] = []
	if _vfx_root != null:
		queue.append(_vfx_root)
	while not queue.is_empty():
		var cur: Node = queue.pop_back()
		if cur is GPUParticles3D:
			particles_total += (cur as GPUParticles3D).amount
		elif cur is GPUParticles2D:
			particles_total += (cur as GPUParticles2D).amount
		elif cur is CPUParticles3D:
			particles_total += (cur as CPUParticles3D).amount
		elif cur is CPUParticles2D:
			particles_total += (cur as CPUParticles2D).amount
		if cur is MeshInstance3D and (cur as MeshInstance3D).material_override is ShaderMaterial:
			shader_materials += 1
		if cur is CanvasItem and (cur as CanvasItem).material is ShaderMaterial:
			shader_materials += 1
		for child in cur.get_children():
			queue.append(child)

	var data: Dictionary = {
		"loaded": _vfx_root != null,
		"framesSampled": _frame_count,
		"peakDrawCalls": _peak_draw_calls,
		"peakPrimitives": _peak_primitives,
		"totalParticleCapacity": particles_total,
		"shaderMaterialCount": shader_materials,
	}
	var f: FileAccess = FileAccess.open(_metrics_out, FileAccess.WRITE)
	if f != null:
		f.store_string(JSON.stringify(data, "  "))
		f.close()
