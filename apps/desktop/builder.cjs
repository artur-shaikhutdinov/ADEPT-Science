const { existsSync } = require("node:fs");
const path = require("node:path");

module.exports = {
  // The app compiles no helper itself: without them it would have no keychain and no sandbox.
  beforePack({ electronPlatformName }) {
    if (electronPlatformName !== "win32") return;
    for (const name of ["adept-win-keychain.exe", "adept-win-sandbox.exe"]) {
      if (!existsSync(path.join(__dirname, "../../dist", name))) throw new Error(`dist/${name} is missing`);
    }
  },
  async afterPack({ electronPlatformName, arch, appOutDir, packager }) {
    const { managerArtifacts, prepareManager, verifyManagerNotices } =
      await import("../../packages/execution/src/managers.ts");
    const cpu = { 1: "x64", 3: "arm64" }[arch];
    const resources =
      electronPlatformName === "darwin"
        ? path.join(appOutDir, packager.appInfo.productFilename + ".app", "Contents", "Resources")
        : path.join(appOutDir, "resources");
    const dir = path.join(resources, "app", "science", "managers");
    const target = electronPlatformName + "-" + cpu;
    await verifyManagerNotices(path.join(resources, "app", "science", "manager-licenses"), target);
    for (const artifact of managerArtifacts(target)) await prepareManager(dir, artifact);
  },
  appId: "science.adept.desktop",
  productName: "ADEPT Science",
  executableName: "adept-science",
  // Installed packages (NSIS, macOS DMG, Linux AppImage) register `.adept`; Portable never writes OS registry keys.
  fileAssociations: [
    {
      ext: "adept",
      name: "ADEPT Science Project Archive",
      description: "ADEPT Science portable project archive (.adept)",
      mimeType: "application/vnd.adept.science.project+zip",
      role: "Viewer",
      rank: "Owner",
    },
  ],
  directories: { output: "release" },
  asar: false,
  npmRebuild: false,
  files: [
    "dist/**",
    "fixtures/**",
    "science/**",
    "packages/science/python/**",
    "!node_modules/**",
    "!**/__pycache__/**",
    "!.p0/**",
  ],
  win: {
    target: [
      { target: "nsis", arch: ["x64"] },
      { target: "portable", arch: ["x64"] },
    ],
    // Windows shows our notifications under the product name and the icon of the .exe, so it must not stay "Electron".
    icon: "apps/desktop/assets/icon.ico",
  },
  nsis: {
    artifactName: "ADEPT-Science-Setup-${version}-win-x64.${ext}",
  },
  portable: {
    artifactName: "ADEPT-Science-${version}-win-x64-portable.${ext}",
  },
  mac: {
    icon: "apps/desktop/assets/icon-mac.png",
    target: [{ target: "dmg", arch: ["arm64", "x64"] }],
    identity: "-",
    category: "public.app-category.education",
    artifactName: "ADEPT-Science-${version}-macos-${arch}.${ext}",
  },
  linux: {
    icon: "apps/desktop/assets/icon.png",
    target: [{ target: "AppImage", arch: ["x64"] }],
    category: "Science",
    artifactName: "ADEPT-Science-${version}-linux-x64.${ext}",
  },
};
