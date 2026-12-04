const http = require("http");
const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.NGUONC_RELAY_KEY || "";
const UPSTREAMS = ["https://phim.nguonc.com/api", "https://nguonc.com/api"];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
const buckets = new Map();
function allowedPath(path) {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") &&
    !path.includes("..") && /^\/(films\/(search|phim-moi-cap-nhat)|film\/[a-z0-9-]+)(\?.*)?$/i.test(path);
}
function rateAllowed(ip) {
  const now = Date.now(), entry = buckets.get(ip);
  if (!entry || now - entry.started > 60000) { buckets.set(ip,{started:now,count:1}); return true; }
  return ++entry.count <= 90;
}
http.createServer(async (req,res) => {
  res.setHeader("Cache-Control","no-store");
  if (req.url === "/health") {
    res.writeHead(200,{"content-type":"application/json"});
    return res.end(JSON.stringify({ok:true,service:"nguonc-relay",region:"singapore"}));
  }
  if (!API_KEY || req.headers["x-relay-key"] !== API_KEY) {
    res.writeHead(401,{"content-type":"application/json"}); return res.end('{"error":"unauthorized"}');
  }
  if (req.method !== "GET") { res.writeHead(405); return res.end(); }
  if (!rateAllowed(req.socket.remoteAddress || "unknown")) { res.writeHead(429); return res.end(); }
  let path;
  try { const u = new URL(req.url,"http://relay.local"); if (u.pathname !== "/proxy") throw Error(); path=u.searchParams.get("path")||""; }
  catch { res.writeHead(404); return res.end(); }
  if (!allowedPath(path)) { res.writeHead(400,{"content-type":"application/json"}); return res.end('{"error":"path_not_allowed"}'); }
  let status=502, detail="";
  for (const base of UPSTREAMS) {
    try {
      const upstream=await fetch(base+path,{headers:{"User-Agent":UA,"Accept":"application/json,text/plain,*/*","Referer":"https://phim.nguonc.com/"},signal:AbortSignal.timeout(9000)});
      const body=await upstream.text();
      if (upstream.ok) { res.writeHead(upstream.status,{"content-type":upstream.headers.get("content-type")||"application/json"}); return res.end(body); }
      status=upstream.status; detail=body.slice(0,180);
    } catch(e) { status=502; detail=e.message; }
  }
  console.log("NguonC upstream failed:",status,detail);
  res.writeHead(status,{"content-type":"application/json"});
  res.end(JSON.stringify({error:"nguonc_upstream_failed",upstreamStatus:status}));
}).listen(PORT,"0.0.0.0",()=>console.log("NguonC Singapore relay listening on",PORT));
