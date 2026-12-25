module.exports = {
  appId: "science.adept.desktop",
  productName: "ADEPT Science",
  executableName: "adept-science",
  directories: { output: "release" },
  asar: false,
  npmRebuild: false,
  files: [
    "dist/**",
    "fixtures/**",
    "science/**",
    "packages/science/python/**",
    "packages/execution/native/win-sandbox-cs/**",
    "packages/harness/native/win-keychain-cs/**",
    "!node_modules/**",
    "!**/__pycache__/**",
    "!.p0/**",
    "!comparison/**",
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
