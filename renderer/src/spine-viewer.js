"use strict"

let runtimePromise
const decoder = new TextDecoder()

function loadRuntime() {
  if (!runtimePromise) {
    runtimePromise = new Promise((resolve, reject) => {
      const script = document.createElement("script")
      script.src = "spine-4.1.js"
      script.onload = () => resolve(window.spine)
      script.onerror = () => {
        script.remove()
        reject(new Error("无法加载 Spine 4.1 WebGL 运行库"))
      }
      document.head.append(script)
    }).catch((error) => {
      runtimePromise = undefined
      throw error
    })
  }
  return runtimePromise
}

function fileName(path) {
  return path.split(/[\\/]/).pop()
}

function atlasPagePath(atlas, page) {
  const name = page.trim().replace(/\\/g, "/")
  if (!name || /[:\x00]/.test(name) || name.startsWith("/") || name.split("/").includes("..")) {
    throw new Error("图集包含无效的贴图路径：" + page)
  }
  return atlas.replace(/\\/g, "/").replace(/[^/]+$/, "") + name
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text) element.textContent = text
  return element
}

function readSkeleton(bytes, path, version) {
  const isJSON = /\.json$/i.test(path)
  const input = isJSON ? JSON.parse(decoder.decode(bytes)) : bytes
  const declared = isJSON ? input?.skeleton?.spine : decoder.decode(bytes.subarray(9, 8 + (bytes[8] ?? 0)))
  if (typeof declared !== "string" || !declared.startsWith(version + ".")) {
    const found = /^\d+\.\d+(?:\.\d+)?$/.test(declared ?? "") ? "，文件版本为 " + declared : ""
    throw new Error("请选择 Spine " + version + " 导出的骨骼文件" + found)
  }
  return { input, isJSON }
}

async function setupPlayer(canvas, config, version, readFile, signal) {
  const [spine, bytes, atlasBytes] = await Promise.all([
    loadRuntime(), readFile(config.skeleton), readFile(config.atlas),
  ])
  signal.throwIfAborted()
  const { input, isJSON } = readSkeleton(bytes, config.skeleton, version)
  const atlas = new spine.TextureAtlas(decoder.decode(atlasBytes))
  if (!atlas.pages.length) throw new Error("图集没有可读取的贴图页")
  const textures = config.textures ?? {}
  const images = await Promise.all(atlas.pages.map(async (page) => {
    const sibling = atlasPagePath(config.atlas, page.name)
    const path = Object.hasOwn(textures, fileName(page.name)) ? textures[fileName(page.name)] : sibling
    const bytes = await readFile(path)
    signal.throwIfAborted()
    const url = URL.createObjectURL(new Blob([bytes]))
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      return image
    } finally {
      URL.revokeObjectURL(url)
    }
  }))
  signal.throwIfAborted()
  const gl = canvas.getContext("webgl", { alpha: false, antialias: true })
  if (!gl) throw new Error("当前环境无法创建 WebGL 预览")
  let scene
  const dispose = () => {
    scene?.dispose()
    atlas.dispose()
    gl.getExtension("WEBGL_lose_context")?.loseContext()
  }
  try {
    atlas.pages.forEach((page, index) => page.setTexture(new spine.GLTexture(gl, images[index])))
    const loader = new spine.AtlasAttachmentLoader(atlas)
    const reader = isJSON ? new spine.SkeletonJson(loader) : new spine.SkeletonBinary(loader)
    const data = reader.readSkeletonData(input)
    const skeleton = new spine.Skeleton(data)
    scene = new spine.SceneRenderer(canvas, gl)
    const offset = new spine.Vector2()
    const size = new spine.Vector2()
    const premultiplied = atlas.pages[0].pma === true

    function pose(animation, time) {
      skeleton.setToSetupPose()
      animation?.apply(skeleton, 0, time, false, null, 1, spine.MixBlend.setup, spine.MixDirection.mixIn)
      skeleton.updateWorldTransform()
    }

    function fit(animation) {
      let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity
      const duration = animation?.duration ?? 0
      for (let sample = 0; sample <= 16; sample++) {
        pose(animation, duration * sample / 16)
        skeleton.getBounds(offset, size)
        if (!(size.x > 0 && size.y > 0)) continue
        left = Math.min(left, offset.x)
        bottom = Math.min(bottom, offset.y)
        right = Math.max(right, offset.x + size.x)
        top = Math.max(top, offset.y + size.y)
      }
      if (!Number.isFinite(left + bottom + right + top)) throw new Error("当前动作和皮肤没有可见的贴图")
      scene.camera.position.set((left + right) / 2, (bottom + top) / 2, 0)
      scene.camera.viewportWidth = canvas.width
      scene.camera.viewportHeight = canvas.height
      scene.camera.zoom = Math.max((right - left) / canvas.width, (top - bottom) / canvas.height) * 1.17
    }

    function draw(animation, time) {
      pose(animation, time)
      gl.clearColor(0.067, 0.071, 0.094, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      scene.begin()
      scene.drawSkeleton(skeleton, premultiplied)
      scene.end()
    }
    return { data, skeleton, fit, draw, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

export function createSpineViewer(config, spec, readFile, onPick) {
  const root = makeElement("div", "spine-viewer")
  const stage = makeElement("div", "spine-stage")
  const message = !config.skeleton ? "请选择 .skel 或 Spine JSON 骨骼文件"
    : !config.atlas ? "请添加 .atlas 图集及对应贴图" : "正在读取 Spine 资源…"
  const status = makeElement("div", "spine-status", message)
  const canvas = makeElement("canvas")
  canvas.width = 340
  canvas.height = 250
  canvas.hidden = true
  canvas.setAttribute("aria-label", "Spine 动画预览")
  stage.append(canvas, status)
  const controls = makeElement("div", "spine-controls")
  controls.hidden = true
  const animationSelect = makeElement("select")
  const skinSelect = makeElement("select")
  animationSelect.setAttribute("aria-label", "动作")
  skinSelect.setAttribute("aria-label", "皮肤")
  const play = makeElement("button", "button secondary small", "暂停")
  play.type = "button"
  const seek = makeElement("input")
  seek.type = "range"
  seek.min = "0"
  seek.step = "0.001"
  seek.setAttribute("aria-label", "动作时间")
  controls.append(animationSelect, skinSelect, play, seek)
  const footer = makeElement("div", "spine-toolbar")
  const button = makeElement("button", "button secondary small", config.skeleton || config.atlas ? "添加或更换资源" : "选择 Spine 资源")
  button.type = "button"
  button.dataset.previewEdit = ""
  button.onclick = onPick
  const versionLabel = makeElement("span", "", config.skeleton ? fileName(config.skeleton) : "")
  footer.append(button, versionLabel)
  root.append(stage, controls, footer)
  const abort = new AbortController()
  let player
  let animation
  let playing = true
  let frame
  let previousTime
  let time = 0

  function draw() {
    seek.value = String(time)
    player.draw(animation, time)
  }

  function tick(timestamp) {
    if (abort.signal.aborted || !playing) return
    const duration = animation?.duration ?? 0
    if (previousTime !== undefined && duration > 0) time = (time + Math.min(.1, (timestamp - previousTime) / 1000)) % duration
    previousTime = timestamp
    draw()
    frame = requestAnimationFrame(tick)
  }

  function setPlaying(value) {
    playing = value
    previousTime = undefined
    cancelAnimationFrame(frame)
    play.textContent = playing ? "暂停" : "播放"
    if (playing && animation?.duration > 0) frame = requestAnimationFrame(tick)
  }

  function updatePose() {
    animation = player.data.findAnimation(animationSelect.value)
    if (skinSelect.value) player.skeleton.setSkinByName(skinSelect.value)
    time = 0
    const hasTimeline = (animation?.duration ?? 0) > 0
    seek.max = String(animation?.duration ?? 0)
    seek.disabled = play.disabled = !hasTimeline
    player.fit(animation)
    draw()
    setPlaying(playing && hasTimeline)
  }

  function showError(error) {
    setPlaying(false)
    status.textContent = error.message || "无法预览 Spine 资源"
    status.hidden = false
    canvas.hidden = true
  }

  function changePose() {
    try {
      updatePose()
      status.hidden = true
      canvas.hidden = false
    } catch (error) { showError(error) }
  }

  animationSelect.onchange = skinSelect.onchange = changePose
  play.onclick = () => setPlaying(!playing)
  seek.oninput = () => {
    setPlaying(false)
    time = Number(seek.value)
    draw()
  }
  if (config.skeleton && config.atlas) {
    setupPlayer(canvas, config, spec.version, readFile, abort.signal).then((result) => {
      if (abort.signal.aborted) { result.dispose(); return }
      player = result
      const { animations, skins, version } = result.data
      for (const item of animations) animationSelect.add(new Option(item.name, item.name))
      animationSelect.value = (animations.find(({ name }) => /idle|stand|wait/i.test(name)) ?? animations[0])?.name ?? ""
      for (const item of skins) skinSelect.add(new Option(item.name, item.name))
      skinSelect.value = (skins.find(({ name }) => name === "normal") ?? skins.find(({ name }) => name === "default") ?? skins[0])?.name ?? ""
      skinSelect.hidden = skins.length < 2
      animationSelect.disabled = !animations.length
      versionLabel.textContent = version + " · " + fileName(config.skeleton)
      controls.hidden = false
      changePose()
    }).catch((error) => { if (!abort.signal.aborted) showError(error) })
  }
  return { root, dispose() {
    abort.abort()
    cancelAnimationFrame(frame)
    player?.dispose()
  } }
}
