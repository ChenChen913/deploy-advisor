// 仅由测试子进程预加载。回环 HTTP/TLS 和生产脚本仍用原生 fetch。
globalThis.fetch = async (url) => {
  if (url !== "https://api.cloudflare.com/client/v4/user/tokens/verify") {
    throw new Error("探针测试出现意外的网络调用");
  }
  return new Response(null, { status: 401 });
};
