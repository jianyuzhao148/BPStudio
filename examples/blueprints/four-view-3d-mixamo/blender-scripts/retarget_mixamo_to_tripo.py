"""
Blender 5.1+ Mixamo FBX -> Tripo GLB 骨架一键动作重定向脚本（防扭曲、防漂移）
用法：
  1. 场景里已有你的紫莲骨架（Armature，23 根骨骼）和已绑定好的单手刀。
  2. File -> Import -> FBX (.fbx) 导入任意一个 Mixamo 单手刀动作文件（会出现 Armature.001）。
  3. 在顶部切到 Scripting 工作区 -> 打开本脚本 -> 点击上方 ▶（Run Script）按钮！
  4. 切回 Layout 工作区，按空格键 Space 即可实时播放并开始手修动作！
"""

import math
import bpy
from mathutils import Quaternion, Vector


def find_armatures():
    arms = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    if len(arms) < 2:
        raise RuntimeError("请先确保场景里有【角色骨架】和刚导入的【Mixamo FBX 动作骨架】共 2 套骨架！")
    # 角色骨架通常骨骼较少且无动作，Mixamo FBX 骨架自带动作
    src = None
    for a in arms:
        if a.animation_data and a.animation_data.action and len(a.data.bones) >= 50:
            src = a
            break
    if src is None:
        src = [a for a in arms if a.animation_data and a.animation_data.action][-1]
    dst = [a for a in arms if a != src][0]
    return dst, src


def compute_facing_quat(dst_arm, src_arm):
    """计算从 Mixamo 源骨架朝向到 Tripo 目标骨架朝向的绕 Z 轴对齐旋转。"""
    def char_right_xy(arm):
        l_bone = arm.data.bones.get("mixamorig:LeftUpLeg") or arm.data.bones.get("mixamorig:LeftArm")
        r_bone = arm.data.bones.get("mixamorig:RightUpLeg") or arm.data.bones.get("mixamorig:RightArm")
        if not l_bone or not r_bone:
            return Vector((1.0, 0.0, 0.0))
        pl = arm.matrix_world @ l_bone.head_local
        pr = arm.matrix_world @ r_bone.head_local
        v = Vector((pr.x - pl.x, pr.y - pl.y, 0.0))
        return v.normalized() if v.length > 1e-6 else Vector((1.0, 0.0, 0.0))

    r_src = char_right_xy(src_arm)
    r_dst = char_right_xy(dst_arm)
    ang = math.atan2(r_src.x * r_dst.y - r_src.y * r_dst.x, r_src.dot(r_dst))
    # 对齐到最近的 90 度倍数（消除轻微歪斜）
    snapped = round(ang / (math.pi * 0.5)) * (math.pi * 0.5)
    return Quaternion((0.0, 0.0, 1.0), snapped)


def get_action_frame_range(src_arm):
    act = src_arm.animation_data.action
    if act and act.frame_range[1] > act.frame_range[0]:
        return int(round(act.frame_range[0])), int(round(act.frame_range[1]))
    return 1, 60


def retarget_mixamo_to_tripo(lock_root_xy=True, delete_source=True):
    scene = bpy.context.scene
    dst, src = find_armatures()
    if bpy.context.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    depsgraph = bpy.context.evaluated_depsgraph_get()
    facing_q = compute_facing_quat(dst, src)
    facing_m = facing_q.to_matrix().to_4x4()

    # 1. 记录两套骨架在 Rest Pose 下的世界朝向（彻底消除 Tripo 手臂 180° Roll 扭曲）
    src_rest_q = {}
    dst_rest_q = {}
    common_bones = []
    dst_mw_q = dst.matrix_world.to_quaternion()
    src_mw_q = src.matrix_world.to_quaternion()

    for b in dst.data.bones:
        if b.name in src.data.bones:
            common_bones.append(b.name)
            dst_rest_q[b.name] = (dst_mw_q @ b.matrix_local.to_quaternion()).normalized()
            src_rest_q[b.name] = (src_mw_q @ src.data.bones[b.name].matrix_local.to_quaternion()).normalized()

    # 按层级从根到末梢排序，确保父骨骼先计算
    def bone_depth(name):
        d = 0
        b = dst.data.bones[name]
        while b.parent:
            d += 1
            b = b.parent
        return d

    common_bones.sort(key=bone_depth)

    # 2. 计算 Hips 垂直缩放比例（适配 Q 版矮个子，防止漂浮或沉地）
    hips_name = "mixamorig:Hips"
    dst_hips_rest_w = dst.matrix_world @ dst.data.bones[hips_name].head_local
    src_hips_rest_w = src.matrix_world @ src.data.bones[hips_name].head_local
    hip_scale = max(0.05, dst_hips_rest_w.z / max(1e-4, src_hips_rest_w.z))

    f_start, f_end = get_action_frame_range(src)
    scene.frame_start = f_start
    scene.frame_end = f_end

    # 为目标骨架准备新 Action（兼容 Blender 5.1 Action Slots）
    src_act_name = src.animation_data.action.name if src.animation_data and src.animation_data.action else "MixamoAnim"
    clean_name = "Retarget_" + src_act_name.replace("Armature.001|", "").replace("Armature|", "")
    if not dst.animation_data:
        dst.animation_data_create()
    new_act = bpy.data.actions.new(name=clean_name)
    dst.animation_data.action = new_act

    # 统一切换所有目标骨骼为四元数旋转，避免欧拉万向锁
    for name in common_bones:
        pb = dst.pose.bones[name]
        pb.rotation_mode = "QUATERNION"
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = Quaternion((1.0, 0.0, 0.0, 0.0))
        pb.scale = (1.0, 1.0, 1.0)

    # 3. 逐帧将源骨架世界旋转增量映射到目标骨架本地旋转，并保持四元数同半球连续（防止插值 360° 翻转/瞬移）
    prev_local_q = {}
    for frame in range(f_start, f_end + 1):
        scene.frame_set(frame)
        depsgraph.update()

        # 先处理 Hips 高度（可选锁定水平 XY 防挥刀跑出画面）
        if hips_name in common_bones:
            src_pb_hips = src.pose.bones[hips_name]
            src_hips_cur_w = src.matrix_world @ src_pb_hips.head
            delta_w = (src_hips_cur_w - src_hips_rest_w) * hip_scale
            delta_w = facing_m @ delta_w
            if lock_root_xy:
                delta_w.x = 0.0
                delta_w.y = 0.0
            # 转回 Hips 骨骼本地空间
            hips_rest_m3 = (dst.matrix_world @ dst.data.bones[hips_name].matrix_local).to_3x3()
            dst_pb_hips = dst.pose.bones[hips_name]
            dst_pb_hips.location = hips_rest_m3.inverted() @ delta_w
            dst_pb_hips.keyframe_insert(data_path="location", frame=frame)

        # 逐根骨骼计算精确世界增量旋转：
        # Q_target_world = (Facing * Q_src_cur * Q_src_rest^-1 * Facing^-1) * Q_dst_rest
        target_world_q = {}
        for name in common_bones:
            src_pb = src.pose.bones[name]
            src_cur_w = (src_mw_q @ src_pb.matrix.to_quaternion()).normalized()
            delta_world = facing_q @ src_cur_w @ src_rest_q[name].inverted() @ facing_q.inverted()
            desired_w = (delta_world @ dst_rest_q[name]).normalized()
            target_world_q[name] = desired_w

            dst_bone = dst.data.bones[name]
            dst_pb = dst.pose.bones[name]
            if dst_bone.parent and dst_bone.parent.name in target_world_q:
                parent_cur_w = target_world_q[dst_bone.parent.name]
                parent_rest_w = dst_rest_q[dst_bone.parent.name]
                rest_rel = parent_rest_w.inverted() @ dst_rest_q[name]
                cur_rel = parent_cur_w.inverted() @ desired_w
                local_q = (rest_rel.inverted() @ cur_rel).normalized()
            else:
                local_q = (dst_rest_q[name].inverted() @ desired_w).normalized()

            if name in prev_local_q and prev_local_q[name].dot(local_q) < 0.0:
                local_q = -local_q
            prev_local_q[name] = local_q.copy()

            dst_pb.rotation_quaternion = local_q
            dst_pb.keyframe_insert(data_path="rotation_quaternion", frame=frame)

    scene.frame_set(f_start)
    if delete_source:
        # 清理临时的 Mixamo FBX 空骨架和自带网格
        to_remove = [src] + [o for o in bpy.data.objects if o.parent == src]
        for obj in to_remove:
            bpy.data.objects.remove(obj, do_unlink=True)

    print(f"[OK] 动作重定向完成：{clean_name}（第 {f_start}~{f_end} 帧，共映射 {len(common_bones)} 根骨骼）")


if __name__ == "__main__":
    retarget_mixamo_to_tripo(lock_root_xy=True, delete_source=True)
