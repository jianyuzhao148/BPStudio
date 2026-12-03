"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { compileDocument } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins, verifyExternalPlugin } = require("../host/plugin-loader.cjs")
const { createServices } = require("../host/services.cjs")

const pluginsRoot = path.join(__dirname, "../examples/plugins")
const androidPluginDir = path.join(pluginsRoot, "android-pack")
const blueprintTemplate = require("../examples/android-jjw2-pack.blueprint.json")

test("android-pack plugin passes strict contract verification and blueprint compiles with zero diagnostics", () => {
  const report = verifyExternalPlugin(androidPluginDir)
  assert.equal(report.ok, true, "android-pack verify failed: " + report.errors.join("; "))
  assert.equal(report.warnings.length, 0, "Unexpected warnings: " + report.warnings.join("; "))
  assert.deepEqual(report.nodeIds, [
    "android.inspect-project",
    "android.sync-assets",
    "android.gradle-build",
    "android.verify-apk",
    "android.adb-install",
  ])
  assert.deepEqual(report.typeIds, ["android.ProjectInfo", "android.ApkArtifact"])

  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })
  const compiled = compileDocument(blueprintTemplate, registry)
  assert.equal(compiled.doc.plugins.length, 1)
  assert.equal(compiled.doc.plugins[0].id, "android-pack")
  const issues = diagnoseDocument(blueprintTemplate, registry)
  assert.equal(issues.length, 0, "Unexpected blueprint diagnostics: " + JSON.stringify(issues))

  // Also degrades cleanly when plugin is not installed
  const tolerant = compileDocument(blueprintTemplate, createRegistry(), { allowMissingPlugins: true })
  assert.ok(tolerant.missingNodes.length >= 2)
  assert.equal(tolerant.missingPlugins[0].id, "android-pack")
})

test("android-pack blueprint runs end-to-end across all resource modes, review gate, error diagnostics, and JDK preflight", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-android-"))
  try {
    const projDir = path.join(root, "core", "frameworks", "runtime-src", "proj.android-studio")
    const appDir = path.join(projDir, "app")
    const assetsRepo = path.join(root, "core", "frameworks", "runtime-src", "assets_repo", "full")
    const packDir = path.join(root, "pack")
    const packToolsDir = path.join(packDir, "pack_tools")
    const packNewAssets = path.join(packDir, "pack_android", "newassets")
    const apksDir = path.join(projDir, "all_apks")
    const sdkDir = path.join(root, "fake-sdk")
    for (const dir of [
      appDir,
      path.join(appDir, "src", "ero18", "assets", "res", "resource", "login"),
      path.join(appDir, "src", "ero18", "assets", "src"),
      path.join(appDir, "src", "opgame", "assets", "res", "resource", "login"),
      path.join(appDir, "src", "opgame", "assets", "src"),
      path.join(appDir, "src", "playhorny", "assets", "res", "resource", "login"),
      path.join(appDir, "src", "playhorny", "assets", "src"),
      path.join(assetsRepo, "src"),
      path.join(assetsRepo, "res", "resource", "login"),
      packToolsDir,
      path.join(packNewAssets, "src"),
      path.join(packNewAssets, "res", "resource", "login"),
      apksDir,
      sdkDir,
    ]) {
      await fs.mkdir(dir, { recursive: true })
    }
    await fs.writeFile(path.join(projDir, "settings.gradle"),
      "include ':game'\nproject(':game').projectDir = new File(settingsDir, 'app')\n")
    await fs.writeFile(path.join(appDir, "build.gradle"), [
      "android {",
      "  compileSdk 34",
      "  defaultConfig { applicationId \"ai.example.game\"; minSdkVersion 26; targetSdkVersion 34 }",
      "  productFlavors {",
      "    ero18 { dimension \"jjw\"; applicationId \"ai.example.game.ero18\"; manifestPlaceholders = [ channel: \"ero18\", pay_channel_id: \"10026\" ] }",
      "    // commentedOut { dimension \"jjw\"; applicationIdSuffix \".commented\" }",
      "    opgame { dimension \"jjw\"; applicationIdSuffix \".opgame\"; manifestPlaceholders = [ channel: \"opgame\", pay_channel_id: \"10027\" ] }",
      "    playhorny { dimension \"jjw\"; applicationIdSuffix \".playhorny\"; manifestPlaceholders = [ channel: \"playhorny\" ] }",
      "  }",
      "  sourceSets { ero18 { assets { srcDir '../../assets_repo/full' } } }",
      "  compileOptions { sourceCompatibility JavaVersion.VERSION_17 }",
      "}",
      "def targetDir = file(\"$project.rootDir/all_apks\")",
    ].join("\n"))
    await fs.writeFile(path.join(projDir, "tggaem.keystore"), "dummy-keystore")
    await fs.writeFile(path.join(projDir, "gradle.properties"),
      "RELEASE_STORE_FILE=../tggaem.keystore\nRELEASE_KEY_ALIAS=demo-alias\nRELEASE_STORE_PASSWORD=secret-should-not-leak\n")
    await fs.writeFile(path.join(projDir, "local.properties"), "sdk.dir=" + sdkDir.replace(/\\/g, "\\\\") + "\n")
    await fs.writeFile(path.join(projDir, process.platform === "win32" ? "gradlew.bat" : "gradlew"), "@echo off\nexit /b 0\n")
    await fs.writeFile(path.join(assetsRepo, "src", "main.luac"), "luac-old")
    await fs.writeFile(path.join(assetsRepo, "src", "md5list.lua"), "return {}")
    await fs.writeFile(path.join(assetsRepo, "src", "config_demo.luac"), "stale-duplicate-config")
    await fs.writeFile(path.join(assetsRepo, "res", "ui.png"), "png-bytes")
    await fs.writeFile(path.join(packNewAssets, "src", "main.luac"), "luac-stale")
    await fs.writeFile(path.join(packNewAssets, "src", "config_demo.luac"), "shared-config-should-not-sync")
    await fs.writeFile(path.join(packNewAssets, "res", "resource", "login", "icon_logo.png"), "shared-logo-should-not-sync")
    for (const fl of ["ero18", "opgame", "playhorny"]) {
      await fs.writeFile(path.join(appDir, "src", fl, "assets", "res", "resource", "login", "icon_logo.png"), fl + "-logo")
      await fs.writeFile(path.join(appDir, "src", fl, "assets", "src", "config_demo.luac"), fl + "-cfg")
    }
    await fs.writeFile(path.join(packToolsDir, "fake_pack.cjs"), [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const step = process.argv[2] || 'unknown';",
      "console.log('fake-pack-cwd=' + process.cwd());",
      "console.log('fake-pack-step=' + step);",
      "fs.writeFileSync(path.join(process.cwd(), 'pack_android', 'newassets', 'src', 'main.luac'), 'luac-' + step);",
    ].join("\n"))
    await fs.writeFile(path.join(apksDir, "jjw_ero18_release_260101.apk"), "fake-apk-ero18")
    await fs.writeFile(path.join(apksDir, "jjw_opgame_release_260101.apk"), "fake-apk-opgame")

    const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
    const registry = createRegistry(loaded.plugins, { isolateExternal: true })

    function findNode(doc, id) {
      return doc.nodes.find((n) => n.id === id)
        ?? (doc.subgraphs ?? []).flatMap((sg) => sg.nodes ?? []).find((n) => n.id === id)
    }

    function makeDoc({ repack = false, compress = false, packApk = true } = {}) {
      const doc = structuredClone(blueprintTemplate)
      const gitFlag = findNode(doc, "gitPullFlag")
      if (gitFlag) gitFlag.config.value = false
      const packApkFlag = doc.nodes.find((n) => n.typeId === "data.boolean" && /Android包/.test(n.name || ""))
      if (packApkFlag) packApkFlag.config.value = packApk
      findNode(doc, "inspect").config = { projectDir: projDir, requestedFlavors: "ero18", probeJava: false }
      findNode(doc, "repackFlag").config.value = repack
      const compressNode = findNode(doc, "compressFlag")
        ?? (doc.subgraphs ?? []).flatMap((sg) => sg.nodes ?? []).find((n) => n.typeId === "data.boolean" && /压/.test(n.name || ""))
      if (compressNode) compressNode.config.value = compress
      findNode(doc, "pack5").config = {
        command: process.execPath,
        args: "pack_tools/fake_pack.cjs build-from-res-temp",
        cwd: packDir,
        timeoutMs: 30000,
      }
      findNode(doc, "pack25").config = {
        command: process.execPath,
        args: "pack_tools/fake_pack.cjs build",
        cwd: packDir,
        timeoutMs: 30000,
      }
      const hotfixInfo = findNode(doc, "hotfixInfo")
      if (hotfixInfo) {
        hotfixInfo.config = {
          command: process.execPath,
          args: "-e \"console.log('fake-hotfix-ok')\"",
          cwd: packDir,
          timeoutMs: 30000,
        }
      }
      findNode(doc, "build").config.dryRun = true
      findNode(doc, "verify").config.requireSigned = false
      return doc
    }

    // 1. Default read-only mode (repack=false): skips pack5 & pack25, leaves assets_repo untouched, revises flavors at review
    const roDoc = makeDoc({ repack: false, compress: false })
    const roEvents = []
    let pauseNote = ""
    await runBlueprint(roDoc, {
      registry,
      services: createServices({ root: projDir }),
      waitForResume(info) {
        pauseNote = info.note
        assert.equal(info.data, "ero18")
        return { action: "resume", hasOverride: true, overrideValue: "ero18, opgame", comment: "追加 opgame 一起出包" }
      },
      onEvent: (event) => roEvents.push(event),
    })

    const allText = pauseNote + "\n" + roEvents.map((e) => JSON.stringify(e)).join("\n")
    assert.doesNotMatch(allText, /secret-should-not-leak/)
    assert.match(pauseNote, /:game/)
    assert.match(pauseNote, /只读校验/)
    assert.match(pauseNote, /Duplicate resources.*src\/config_demo\.luac/)
    assert.doesNotMatch(pauseNote, /commentedOut/)
    assert.equal(roEvents.some((e) => e.type === "node" && (e.nodeId === "pack5" || e.nodeId === "pack25")), false)
    assert.equal(await fs.readFile(path.join(assetsRepo, "src", "main.luac"), "utf8"), "luac-old")

    const buildDoneEvents = roEvents.filter((e) => e.type === "node" && e.nodeId === "build" && e.state?.phase === "completed")
    assert.equal(buildDoneEvents.length, 2, "Expected both ero18 and opgame to build in loop")
    const verifyDoneEvents = roEvents.filter((e) => e.type === "node" && e.nodeId === "verify" && e.state?.phase === "completed")
    assert.equal(verifyDoneEvents.length, 2, "Expected both APKs to be verified")
    assert.equal(verifyDoneEvents[0].state.outputPreview?.kind, "kv")

    // 2. Mode 5 only (repack=true, compress=false): runs pack5 in packDir cwd, then syncs newassets -> assets_repo while pruning flavor conflicts
    const pack5Doc = makeDoc({ repack: true, compress: false })
    const pack5Events = []
    let pack5Note = ""
    const hasRejectBranch = pack5Doc.edges.some((e) => e.from.nodeId === "review" && e.from.pinId === "rejected")
    const runPack5 = runBlueprint(pack5Doc, {
      registry,
      services: createServices({ root: projDir }),
      waitForResume(info) {
        pack5Note = info.note
        return { action: "reject", comment: "仅验证资源打包 5" }
      },
      onEvent: (event) => pack5Events.push(event),
    })
    if (hasRejectBranch) await runPack5
    else await assert.rejects(runPack5, /人工核查已驳回/)
    assert.equal(pack5Events.some((e) => e.type === "node" && e.nodeId === "pack5" && e.state?.phase === "completed"), true)
    assert.equal(pack5Events.some((e) => e.type === "node" && e.nodeId === "pack25"), false)
    assert.ok(pack5Events.some((e) => e.type === "log" && e.message.includes("fake-pack-step=build-from-res-temp")))
    assert.match(pack5Note, /同步复制/)
    assert.match(pack5Note, /已自动排除渠道覆写冲突（2）/)
    assert.doesNotMatch(pack5Note, /Duplicate resources/)
    assert.equal(await fs.readFile(path.join(assetsRepo, "src", "main.luac"), "utf8"), "luac-build-from-res-temp")
    await assert.rejects(fs.access(path.join(assetsRepo, "src", "config_demo.luac")))
    await assert.rejects(fs.access(path.join(assetsRepo, "res", "resource", "login", "icon_logo.png")))

    // 3. Mode 2+5 (repack=true, compress=true): runs pack25 in packDir cwd, then syncs newassets -> assets_repo
    const pack25Doc = makeDoc({ repack: true, compress: true })
    const pack25Events = []
    const runPack25 = runBlueprint(pack25Doc, {
      registry,
      services: createServices({ root: projDir }),
      waitForResume() {
        return { action: "reject", comment: "仅验证资源打包 2+5" }
      },
      onEvent: (event) => pack25Events.push(event),
    })
    if (hasRejectBranch) await runPack25
    else await assert.rejects(runPack25, /人工核查已驳回/)
    assert.equal(pack25Events.some((e) => e.type === "node" && e.nodeId === "pack25" && e.state?.phase === "completed"), true)
    assert.equal(pack25Events.some((e) => e.type === "node" && e.nodeId === "pack5"), false)
    assert.ok(pack25Events.some((e) => e.type === "log" && e.message.includes("fake-pack-step=build")))
    assert.equal(await fs.readFile(path.join(assetsRepo, "src", "main.luac"), "utf8"), "luac-build")

    // 4. Rejecting at human review cancels packaging cleanly without running Gradle
    const cancelEvents = []
    const runCancel = runBlueprint(roDoc, {
      registry,
      services: createServices({ root: projDir }),
      waitForResume() {
        return { action: "reject", comment: "版本号暂未确认" }
      },
      onEvent: (event) => cancelEvents.push(event),
    })
    if (hasRejectBranch) {
      await runCancel
      assert.ok(cancelEvents.some((e) => e.type === "log" && e.message.includes("版本号暂未确认")))
    } else {
      await assert.rejects(runCancel, /版本号暂未确认/)
    }
    assert.equal(cancelEvents.some((e) => e.type === "node" && e.nodeId === "build"), false)

    // 5. Failing Gradle build surfaces full "What went wrong", compiler errors, Caused by, and saved log path
    await fs.writeFile(
      path.join(projDir, process.platform === "win32" ? "gradlew.bat" : "gradlew"),
      process.platform === "win32"
        ? [
          "@echo off",
          "echo ^> Task :game:compileEro18ReleaseJavaWithJavac FAILED",
          "echo AppActivity.java:42: error: cannot find symbol 1>&2",
          "echo FAILURE: Build failed with an exception. 1>&2",
          "echo * What went wrong: 1>&2",
          "echo Execution failed for task ':game:compileEro18ReleaseJavaWithJavac'. 1>&2",
          "echo ^> Compilation failed; see the compiler error output for details. 1>&2",
          "echo Caused by: java.lang.IllegalStateException: missing SDK jar 1>&2",
          "echo * Try: 1>&2",
          "echo ^> Run with --stacktrace option 1>&2",
          "exit /b 1",
        ].join("\r\n")
        : "#!/bin/sh\necho 'AppActivity.java:42: error: cannot find symbol' >&2\necho '* What went wrong:' >&2\necho 'Execution failed for task :game:compileEro18ReleaseJavaWithJavac.' >&2\necho 'Caused by: java.lang.IllegalStateException: missing SDK jar' >&2\nexit 1\n",
    )
    const failDoc = makeDoc({ repack: false, compress: false })
    findNode(failDoc, "build").config.dryRun = false
    const failEvents = []
    await runBlueprint(failDoc, {
      registry,
      services: createServices({ root: projDir }),
      waitForResume() { return { action: "resume" } },
      onEvent: (event) => failEvents.push(event),
    })
    const errLog = failEvents.find((e) => e.type === "log" && e.message.includes("渠道构建失败"))
    assert.ok(errLog, "Expected failure branch log")
    assert.match(errLog.message, /Execution failed for task ':game:compileEro18ReleaseJavaWithJavac'/)
    assert.match(errLog.message, /AppActivity\.java:42: error: cannot find symbol/)
    assert.match(errLog.message, /missing SDK jar/)
    assert.match(errLog.message, /完整构建日志已保存：/)
    const logPathMatch = /完整构建日志已保存：([^\r\n]+)/.exec(errLog.message)
    assert.ok(logPathMatch && logPathMatch[1])
    await fs.rm(logPathMatch[1], { force: true })

    // 6. Preflight blocks incompatible JDK 21 against AGP 7.4.2 before Gradle even starts
    const fakeJdk21 = path.join(root, "fake-jdk-21")
    await fs.mkdir(path.join(fakeJdk21, "bin"), { recursive: true })
    await fs.writeFile(path.join(fakeJdk21, "bin", process.platform === "win32" ? "java.exe" : "java"), "")
    await fs.writeFile(path.join(fakeJdk21, "release"), 'JAVA_VERSION="21.0.12"\n')
    await fs.writeFile(path.join(projDir, "build.gradle"),
      "buildscript { dependencies { classpath 'com.android.tools.build:gradle:7.4.2' } }\n")
    const badJdkDoc = makeDoc({ repack: false, compress: false })
    badJdkDoc.nodes.find((n) => n.id === "inspect").config = {
      projectDir: projDir,
      requestedFlavors: "ero18",
      javaHome: fakeJdk21,
      probeJava: true,
    }
    await assert.rejects(
      runBlueprint(badJdkDoc, { registry, services: createServices({ root: projDir }), waitForResume() { return { action: "resume" } } }),
      /JDK 版本不兼容.*21\.0\.12.*AGP 7\.4\.2/,
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
