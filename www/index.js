// Sends www.tockodile.com to the same address on tockodile.com.
export default {
  fetch(request) {
    const url = new URL(request.url);
    url.protocol = "https:";
    url.hostname = "tockodile.com";
    url.port = "";
    return new Response(null, { status: 301, headers: { location: url.href, "strict-transport-security": "max-age=31536000" } });
  },
};
