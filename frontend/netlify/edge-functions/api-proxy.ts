/**
 * api-proxy — proxy da API com retry para o free tier do Render.
 *
 * POR QUE ISTO EXISTE
 *
 * O backend roda no plano free do Render, que HIBERNA a instância depois de
 * ~15 minutos sem tráfego. Com a instância dormindo, o Render responde 502 na
 * hora (com x-render-routing: no-deploy) enquanto acorda o processo em
 * segundo plano — o pedido que deu o gatilho é perdido.
 *
 * O efeito visível: o usuário preenche o cadastro, clica em "Criar conta" e
 * recebe "Request failed with status code 502". O cadastro não finaliza
 * porque o POST de criação de conta foi o primeiro a chegar numa instância
 * dormindo.
 *
 * O que esta função faz:
 *
 *   1. encaminha o pedido para o backend preservando método, cabeçalhos,
 *      corpo e query string;
 *   2. se a resposta for 502/503/504 (ou a conexão falhar), TENTA DE NOVO
 *      com espera crescente — cada tentativa reforça o pedido de acordar a
 *      instância do Render (medição em dez/2026: ~58% das chamadas devolvem
 *      502, então 5 tentativas deixam a chance de falha em ~2%);
 *   3. devolve a resposta do backend com status e cabeçalhos intactos
 *      (inclusive os de CORS, que o navegador precisa para aceitar).
 *
 * A edge function roda ANTES das regras de redirect do netlify.toml
 * (a Netlify avalia as edge functions primeiro e só depois os redirects),
 * então este proxy com retry substitui o proxy simples de [[redirects]].
 *
 * Runtime: Deno (Netlify Edge Functions). TypeScript sem build step.
 */

// Host do backend. Precisa ser o mesmo dos redirects em netlify.toml.
// Pode ser sobrescrito por variável de ambiente (BACKEND_URL) — usado nos
// testes locais e útil se o host do Render mudar sem deploy do frontend.
const BACKEND_PADRAO = "https://essencia-backend-o2mw.onrender.com";

function env(nome: string, padrao: string): string {
  try {
    const deno = (globalThis as any).Deno;
    if (deno?.env?.get) return deno.env.get(nome) || padrao;
  } catch {
    /* segue para o process.env */
  }
  const v = (globalThis as any).process?.env?.[nome];
  return v || padrao;
}

function backendUrl(): string {
  return env("BACKEND_URL", BACKEND_PADRAO);
}

// Quantas vezes tentamos antes de desistir.
const TENTATIVAS = Number(env("PROXY_TENTATIVAS", "5"));
// Espera (ms) antes de cada tentativa. A primeira é imediata: se a
// instância estiver acordada, o usuário não sente nada.
const ESPERAS = env("PROXY_ESPERAS_MS", "0,1500,3000,6000,10000")
  .split(",")
  .map((n) => Number(n));

// Status que valem nova tentativa: o backend hibernado responde 502.
const STATUS_RETRY = new Set([502, 503, 504]);

// Tempo máximo de cada tentativa. Generoso o bastante para a instância
// terminar de subir (o Render leva 30-60s do zero).
const TIMEOUT_TENTATIVA_MS = Number(env("PROXY_TIMEOUT_MS", "45000"));

const HOP_BY_HOP = [
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  // Não pedimos gzip: o fetch do Deno descomprime o corpo automaticamente,
  // mas o header content-encoding continuaria na resposta e o navegador
  // tentaria descomprimir bytes já descomprimidos.
  "accept-encoding",
];

function dormir(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RespostaGuardada {
  status: number;
  headers: Headers;
  cookies: string[];
  corpo: ArrayBuffer | null;
}

/** Lê a resposta do upstream UMA vez e guarda tudo. */
async function guardar(resposta: Response): Promise<RespostaGuardada> {
  const headers = new Headers(resposta.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");

  const cookies =
    typeof resposta.headers.getSetCookie === "function"
      ? resposta.headers.getSetCookie()
      : [];
  if (cookies.length) headers.delete("set-cookie");

  const semCorpo = resposta.status === 204 || resposta.status === 304;
  const corpo = semCorpo ? null : await resposta.arrayBuffer();
  return { status: resposta.status, headers, cookies, corpo };
}

/** Monta a resposta final para o cliente. */
function montar(guardada: RespostaGuardada, tentativas: number): Response {
  const headers = new Headers(guardada.headers);
  headers.set("x-backend-attempts", String(tentativas));
  const saida = new Response(guardada.corpo, {
    status: guardada.status,
    headers,
  });
  for (const cookie of guardada.cookies) saida.headers.append("set-cookie", cookie);
  return saida;
}

export default async function apiProxy(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const destino = backendUrl() + url.pathname + url.search;

  // O corpo do pedido é lido UMA vez: a Request só pode ser consumida uma
  // vez e as tentativas precisam reenviá-lo.
  let corpo: ArrayBuffer | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      corpo = await request.arrayBuffer();
    } catch {
      corpo = new ArrayBuffer(0);
    }
  }

  const headers = new Headers(request.headers);
  for (const h of HOP_BY_HOP) headers.delete(h);
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  headers.set("x-proxy", "netlify-edge");

  let ultima: RespostaGuardada | undefined;
  let ultimoErro: unknown;

  for (let i = 0; i < TENTATIVAS; i++) {
    if (ESPERAS[i]) await dormir(ESPERAS[i]);

    try {
      const resposta = await fetch(destino, {
        method: request.method,
        headers,
        body: corpo,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_TENTATIVA_MS),
      });

      const guardada = await guardar(resposta);
      ultima = guardada;

      // Resposta boa (inclusive 4xx do app, que são erro do usuário e não
      // do infraestrutura): devolve sem repetir.
      if (!STATUS_RETRY.has(guardada.status)) {
        return montar(guardada, i + 1);
      }
      // 502/503/504: a instância está dormindo — tenta de novo. Cada
      // tentativa reforça o pedido de "acordar" no Render.
    } catch (erro) {
      ultimoErro = erro;
    }
  }

  // Todas as tentativas falharam. Se houve alguma resposta do upstream,
  // devolve ela (o usuário vê o erro real do backend). Senão, 502 do edge.
  if (ultima) return montar(ultima, TENTATIVAS);

  return new Response(
    JSON.stringify({
      error: "Backend indisponível",
      detalhe: String((ultimoErro as Error)?.message ?? ultimoErro ?? "sem resposta"),
    }),
    {
      status: 502,
      headers: {
        "content-type": "application/json",
        "x-backend-attempts": String(TENTATIVAS),
      },
    }
  );
}

// O path também é declarado no netlify.toml (aqui fica o fallback para
// quem instala a função por outro meio).
export const config = {
  path: ["/api/*", "/uploads/*"],
};
