const messages = {
  en: {
    title: "About Burt", description: "An AI workspace for local projects.", version: "Version",
    build: "Build", releases: "Release notes", source: "Source code", license: "MIT License",
  },
  zh: {
    title: "关于 Burt", description: "面向本地项目的 AI 工作台。", version: "版本",
    build: "构建", releases: "发布记录", source: "项目源码", license: "MIT 许可证",
  },
  ja: {
    title: "Burt について", description: "ローカルプロジェクト向けの AI ワークスペース。", version: "バージョン",
    build: "ビルド", releases: "リリース情報", source: "ソースコード", license: "MIT ライセンス",
  },
};
const params = new URLSearchParams(location.search);
const language = ["zh", "ja"].includes(params.get("locale")) ? params.get("locale") : "en";
const copy = messages[language];
const byId = id => document.getElementById(id);

document.documentElement.lang = language;
document.title = copy.title;
for (const id of ["description", "releases", "source", "license"]) byId(id).textContent = copy[id];
byId("version-label").textContent = copy.version;
byId("build-label").textContent = copy.build;
byId("version").textContent = params.get("version");

const builtAt = params.get("builtAt");
if (builtAt) {
  const date = new Date(builtAt);
  byId("date").dateTime = builtAt;
  byId("date").textContent = new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(date);
  byId("build").textContent = builtAt.slice(0, 19).replaceAll("-", "").replaceAll(":", "").replace("T", ".") + "Z";
  byId("build-line").hidden = false;
}

const icon = params.get("icon");
if (icon?.startsWith("data:image/png;base64,")) {
  byId("mark").src = icon;
  byId("mark").hidden = false;
}
window.addEventListener("keydown", event => {
  if (event.key === "Escape") window.close();
});
