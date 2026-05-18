import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { kakaoPlugin } from "./api.js";
import { KakaoChannelConfigSchema } from "./src/config-schema.js";
import { setKakaoRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "kakao",
  name: "Kakao",
  description: "KakaoTalk official chatbot skill channel plugin",
  plugin: kakaoPlugin,
  configSchema: KakaoChannelConfigSchema,
  setRuntime: setKakaoRuntime,
});
