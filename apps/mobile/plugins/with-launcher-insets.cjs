const fs = require("node:fs/promises");
const path = require("node:path");
const { XML, withFinalizedMod } = require("expo/config-plugins");

const foreground = "@mipmap/ic_launcher_foreground";
const insetForeground = "@drawable/citygo_launcher_foreground";
const insetXml = `<?xml version="1.0" encoding="utf-8"?>
<inset xmlns:android="http://schemas.android.com/apk/res/android"
    android:drawable="${foreground}"
    android:insetLeft="16.67%"
    android:insetTop="16.67%"
    android:insetRight="16.67%"
    android:insetBottom="16.67%" />
`;

async function insetAdaptiveIcon(contents) {
  const document = await XML.parseXMLAsync(contents);
  const layers = document["adaptive-icon"]?.foreground;
  if (!Array.isArray(layers) || layers.length !== 1 || !layers[0].$) {
    throw new Error("CityGo requires one generated adaptive icon foreground.");
  }
  const drawable = layers[0].$["android:drawable"];
  if (drawable === insetForeground) return contents;
  if (drawable !== foreground) {
    throw new Error(
      "CityGo adaptive icon foreground differs from the Expo template.",
    );
  }
  layers[0].$["android:drawable"] = insetForeground;
  return `<?xml version="1.0" encoding="utf-8"?>\n${XML.format(document)}\n`;
}

module.exports = function withCityGoLauncherInsets(config) {
  if (!config.android?.adaptiveIcon?.foregroundImage) return config;
  // Expo generates icon bitmaps/XML in its dangerous mod. Finalized mods run
  // last, so every prebuild deterministically re-applies one XML inset layer.
  return withFinalizedMod(config, [
    "android",
    async (mod) => {
      const res = path.join(
        mod.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
      );
      const icons = ["ic_launcher.xml", "ic_launcher_round.xml"];
      // Validate both inputs before changing either resource. Keep background and
      // optional monochrome layers, all legacy icons and original raster untouched.
      const replacements = await Promise.all(
        icons.map(async (name) => {
          const target = path.join(res, "mipmap-anydpi-v26", name);
          const contents = await fs.readFile(target, "utf8");
          return { target, contents: await insetAdaptiveIcon(contents) };
        }),
      );
      const drawable = path.join(res, "drawable-v26");
      await fs.mkdir(drawable, { recursive: true });
      // A fractional inset follows actual drawable bounds rather than display dp.
      // 108 * (1 - 2 * .1667) ~= 72; the existing CG art's ~87% width is ~63,
      // inside Android's central 66 safe zone, with no bitmap resampling.
      await fs.writeFile(
        path.join(drawable, "citygo_launcher_foreground.xml"),
        insetXml,
        "utf8",
      );
      await Promise.all(
        replacements.map(({ target, contents }) =>
          fs.writeFile(target, contents, "utf8"),
        ),
      );
      return mod;
    },
  ]);
};
