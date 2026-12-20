import { defineConfig, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// This SPA is the screen an Android WebView loads — not a hosted web service. The build
// output (dist/) is what the Android shell embeds and points its WebView at; it talks to
// the local node (surfaces/localhost) over HTTP. base: "./" makes every asset URL
// relative so the bundle works under the WebView's origin (127.0.0.1/file) unchanged.
// The dev server proxies /events + /rpc to a running surfaces/localhost (port 4317) so
// `vite dev` can drive a real core in a desktop browser while building the UI.
const appProxy: ProxyOptions = {
  target: "http://127.0.0.1:4317",
  changeOrigin: true,
  configure(proxy) {
    proxy.on("proxyReq", (outgoing, incoming) => {
      if (incoming.headers.origin && incoming.headers.origin !== `http://${incoming.headers.host}`) {
        outgoing.destroy(new Error("Cross-origin local API request"));
        return;
      }
      // The development proxy is same-origin to its UI. Authenticate to the
      // backend with the capability; do not forward a different port's Origin.
      outgoing.removeHeader("origin");
    });
  },
};

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: {
      "/session": appProxy,
      "/events": appProxy,
      "/rpc": appProxy,
    },
  },
});
