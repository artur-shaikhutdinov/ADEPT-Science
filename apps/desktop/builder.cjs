module.exports = {
  appId: "science.adept.desktop",
  productName: "ADEPT Science",
  executableName: "adept-science",
  directories: { output: "release" },
  asar: false,
  files: [
    "dist/**",
    "fixtures/**",
    "science/**",
    "packages/science/python/**",
    "!**/__pycache__/**",
  ],
  win: { target: "nsis", signAndEditExecutable: false },
  mac: { target: "dmg", identity: "-", category: "public.app-category.education" },
  linux: { target: "AppImage", category: "Science" },
};
