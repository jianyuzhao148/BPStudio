"use strict"

const WORKSPACE_ARTIFACTS = ".bps/artifacts"
const LEGACY_ARTIFACTS = ".bpstudio-outputs"

function isArtifactPath(relativePath) {
  const normalized = "/" + relativePath.replace(/\\/g, "/").toLowerCase() + "/"
  return normalized.includes("/" + WORKSPACE_ARTIFACTS + "/")
    || normalized.includes("/" + LEGACY_ARTIFACTS + "/")
}

async function artifactGroup(name, identity) {
  if (!identity) return "workspace"
  const label = Array.from(String(name ?? "").normalize("NFC").replace(/[.<>:"/\\|?*\x00-\x1f]/g, "_").trim())
    .slice(0, 40).join("").trimEnd() || "蓝图"
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity))
  const suffix = Array.from(new Uint8Array(digest, 0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("")
  return label + "-" + suffix
}

module.exports = { WORKSPACE_ARTIFACTS, isArtifactPath, artifactGroup }
