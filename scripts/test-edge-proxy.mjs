/**
 * test-edge-proxy.mjs — testa a edge function de proxy da API.
 *
 * POR QUE EXISTE
 *
 * A edge function frontend/netlify/edge-functions/api-proxy.ts fica no
 * caminho de TODA requisição da API. Um erro nela derruba o site inteiro —
 * e o único jeito de testar de verdade (retry, headers, corpo, status) é
 * rodando a função, não lendo o código.
 *
 * O teste sobe um backend falso que responde 502 nas primeiras chamadas
 * (o comportamento do Render hibernado) e confere que a função insistiu.
 *
 * USO: node scripts/test-edge-proxy.mjs
 */
import http from "node:http";

const mod = await import("../frontend/netlify/edge-functions/api-proxy.ts");
const apiProxy = mod.default;

let PASS = 0;
let FAIL = 0;
const ok = (m) => { PASS++; console.log("  \x1b[32m✓\x1b[0m " + m); };
const bad = (m) => { FAIL++; console.log("  \x1b[31m✗\x1b[0m " + m); };

function backendFalso(handler) {
  const chamadas = [];
  const srv = http.createServer((req, res) => {
    let corpo = "";
    req.on("data", (c) => (corpo += c));
    req.on("end", () => {
      chamadas.push({ method: req.method, url: req.url, body: corpo, headers: req.headers });
      handler(req, res, chamadas.length, corpo);
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const url = "http://127.0.0.1:" + srv.address().port;
      resolve({ url, chamadas, fechar: () => new Promise((r) => srv.close(r)) });
    });
  });
}

const req = (caminho, init = {}) =>
  new Request("https://essencia-do-cuidar.netlify.app" + caminho, init);

console.log("\n[1] Repassa a resposta do backend intacta");
{
  const b = await backendFalso((rq, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "https://essencia-do-cuidar.netlify.app",
      "x-custom": "preservado",
    });
    res.end(JSON.stringify({ ok: true, dado: 42 }));
  });
  process.env.BACKEND_URL = b.url;
  const r = await apiProxy(req("/api/health"));
  const corpo = await r.json();
  r.status === 200 ? ok("status 200") : bad("status " + r.status);
  corpo.ok === true && corpo.dado === 42 ? ok("corpo JSON intacto") : bad("corpo " + JSON.stringify(corpo));
  r.headers.get("x-custom") === "preservado" ? ok("header customizado preservado") : bad("header customizado perdido");
  r.headers.get("access-control-allow-origin") === "https://essencia-do-cuidar.netlify.app"
    ? ok("header de CORS preservado") : bad("header de CORS perdido");
  r.headers.get("x-backend-attempts") === "1" ? ok("1 tentativa (sem retry desnecessário)") : bad("tentativas: " + r.headers.get("x-backend-attempts"));
  await b.fechar();
}

console.log("\n[2] Insiste quando o backend responde 502 (Render hibernado)");
{
  process.env.PROXY_ESPERAS_MS = "0,50,50";
  const b = await backendFalso((rq, res, n) => {
    if (n < 3) {
      res.writeHead(502, { "content-type": "text/html", "x-render-routing": "no-deploy" });
      res.end("<html>502</html>");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, acordou: true }));
    }
  });
  process.env.BACKEND_URL = b.url;
  const r = await apiProxy(req("/api/health"));
  const corpo = await r.json();
  r.status === 200 ? ok("resposta final 200") : bad("status " + r.status);
  corpo.acordou === true ? ok("corpo da tentativa bem-sucedida") : bad("corpo " + JSON.stringify(corpo));
  b.chamadas.length === 3 ? ok("3 chamadas ao backend (2x 502 + 1x 200)") : bad(b.chamadas.length + " chamadas");
  r.headers.get("x-backend-attempts") === "3" ? ok("header x-backend-attempts = 3") : bad("header = " + r.headers.get("x-backend-attempts"));
  await b.fechar();
}

console.log("\n[3] Erro do app (409) volta na hora, sem repetir");
{
  process.env.PROXY_ESPERAS_MS = "0,50,50";
  const b = await backendFalso((rq, res) => {
    res.writeHead(409, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "E-mail já cadastrado" }));
  });
  process.env.BACKEND_URL = b.url;
  const r = await apiProxy(req("/api/auth/cadastro", { method: "POST", body: "{}" }));
  r.status === 409 ? ok("status 409 preservado") : bad("status " + r.status);
  b.chamadas.length === 1 ? ok("1 chamada só (não insistiu em erro do app)") : bad(b.chamadas.length + " chamadas");
  await b.fechar();
}

console.log("\n[4] Método, corpo e query string chegam no backend");
{
  const b = await backendFalso((rq, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  process.env.BACKEND_URL = b.url;
  await apiProxy(req("/api/profissionais/me?x=1", {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer token-teste" },
    body: JSON.stringify({ bio: "ola" }),
  }));
  const c = b.chamadas[0];
  c.method === "PUT" ? ok("método PUT repassado") : bad("método " + c.method);
  c.url === "/api/profissionais/me?x=1" ? ok("path + query string repassados") : bad("url " + c.url);
  c.body === "{\"bio\":\"ola\"}" ? ok("corpo repassado") : bad("corpo " + c.body);
  c.headers.authorization === "Bearer token-teste" ? ok("header Authorization repassado") : bad("Authorization perdido");
  await b.fechar();
}

console.log("\n[5] Quando o backend não volta, devolve o último 502 do upstream");
{
  process.env.PROXY_ESPERAS_MS = "0,50,50";
  const b = await backendFalso((rq, res) => {
    res.writeHead(502, { "content-type": "text/html" });
    res.end("<html>502</html>");
  });
  process.env.BACKEND_URL = b.url;
  const r = await apiProxy(req("/api/health"));
  r.status === 502 ? ok("status 502 devolvido") : bad("status " + r.status);
  b.chamadas.length === 5 ? ok("5 tentativas (o limite)") : bad(b.chamadas.length + " chamadas");
  await b.fechar();
}

console.log("\n[6] Contra o backend real (Render)");
{
  delete process.env.BACKEND_URL;
  process.env.PROXY_ESPERAS_MS = "0,2000,6000,12000";
  const email = "proxy-test-" + Date.now() + "@exemplo.com";
  const r = await apiProxy(req("/api/auth/cadastro", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://essencia-do-cuidar.netlify.app" },
    body: JSON.stringify({
      tipo_usuario: "profissional", nome: "Teste Proxy",
      email: email, senha: "senha12345", telefone: "11988887777",
    }),
  }));
  const txt = await r.text();
  if (r.status === 201) {
    ok("cadastro criado no backend real (201) — " + email);
    r.headers.get("access-control-allow-origin") === "https://essencia-do-cuidar.netlify.app"
      ? ok("CORS liberado para o site oficial")
      : bad("CORS: " + r.headers.get("access-control-allow-origin"));
  } else if (r.status === 409) {
    ok("e-mail já existia (409) — resposta do app preservada");
  } else {
    bad("status " + r.status + ": " + txt.slice(0, 160));
  }
}

console.log("\n============================================================");
console.log("  \x1b[32mPassou: " + PASS + "\x1b[0m | \x1b[31mFalhou: " + FAIL + "\x1b[0m");
console.log("============================================================");
process.exit(FAIL === 0 ? 0 : 1);
