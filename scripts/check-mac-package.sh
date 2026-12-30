set -euo pipefail
arch="${1:?missing architecture}"
output="release/$(node -p "require('./package.json').version")"
apps=("$output"/mac*/OpenMigo.app)
[[ ${#apps[@]} == 1 && -d "${apps[0]}" ]]
for format in dmg zip; do
  files=("$output"/*."$format")
  [[ ${#files[@]} == 1 && -s "${files[0]}" && "${files[0]}" == *"_${arch}.$format" ]]
done

# 开发目录里的 sharp 可用时，安装包仍可能漏掉 libvips。只从包内加载，避免回退到构建机的依赖。
ELECTRON_RUN_AS_NODE=1 "${apps[0]}/Contents/MacOS/OpenMigo" -e '
  const assert = require("node:assert/strict")
  assert.equal(process.arch, process.argv[1])
  const root = process.resourcesPath + "/app.asar/"
  const bundled = require("node:module").createRequire(root + "package.json")
  for (const id of ["@img/sharp-" + process.platform + "-" + process.arch + "/sharp.node", "sharp"]) {
    assert.ok(bundled.resolve(id).startsWith(require("node:path").normalize(root)))
    bundled(id)
  }
  const sharp = bundled("sharp")
  sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } })
    .png().toBuffer().then(bytes => {
      assert.ok(bytes.length)
      console.log(process.arch, sharp.versions.vips, bytes.length)
    }).catch(error => { console.error(error); process.exitCode = 1 })
' "$arch"
[[ -s "$output/latest-mac.yml" ]]
grep -q "_${arch}\.zip" "$output/latest-mac.yml"
grep -q "sha512:" "$output/latest-mac.yml"

# 校验 macOS 安装包 Info.plist 包含麦克风用途声明且不申请摄像头用途声明
info_plist="${apps[0]}/Contents/Info.plist"
[[ -s "$info_plist" ]]
grep -q "<key>NSMicrophoneUsageDescription</key>" "$info_plist"
! grep -q "<key>NSCameraUsageDescription</key>" "$info_plist"

cp "$output/latest-mac.yml" "$output/latest-mac-$arch.yml"
