import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { PluginRuntime } from "../runtime-api.js";

const { setRuntime: setKakaoRuntime, getRuntime: getKakaoRuntime } =
  createPluginRuntimeStore<PluginRuntime>("Kakao runtime not initialized");

export { getKakaoRuntime, setKakaoRuntime };
