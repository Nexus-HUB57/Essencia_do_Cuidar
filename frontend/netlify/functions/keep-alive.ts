/**
 * keep-alive — ping periódico no backend para manter a instância acordada.
 *
 * POR QUE EXISTE
 *
 * O backend roda no plano free do Render, que hiberna a instância depois de
 * ~15 min sem tráfego. A instância hibernada devolve 502 (com
 * x-render-routing: no-deploy) — foi exatamente o que fez o "Criar conta"
 * falhar no cadastro (medição em dez/2026: ~58% das chamadas devolvem 502).
 *
 * O keep-alive que existia rodava no GitHub Actions com cron */10 — mas o
 * GitHub entrega esses jobs com 8 a 13 HORAS de atraso (medido: 35 execuções
 * em 4 dias, em vez de 576). Ou seja, a instância passava a maior parte do
 * tempo dormindo.
 *
 * O agendador da Netlify é pontual, e Scheduled Functions existem em todos os
 * planos. Este ping de 5 em 5 minutos mantém a instância viva.
 *
 * Também é uma segunda camada: a edge function api-proxy.rbate em 502.
 *
 * Runtime: Deno (Netlify Functions).
 */

const BACKEND =
  Deno.env.get("BACKEND_URL") ?? "https://essencia-backend-o2mw.onrender.com";

export default async () => {
  const url = BACKEND + "/api/health";
  try {
    const resposta = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const corpo = await resposta.text();
    console.log("[keep-alive] " + resposta.status + " " + corpo.slice(0, 160));
    return new Response(corpo, {
      status: resposta.status,
      headers: { "content-type": "application/json" },
    });
  } catch (erro) {
    console.warn("[keep-alive] falhou: " + String(erro));
    // 200 de propósito: o agendador não deve alertar por cada falha.
    return new Response(JSON.stringify({ ok: false, erro: String(erro) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
};

// A cada 5 minutos — o suficiente para nunca passar de 15 min sem tráfego.
export const config = { schedule: "*/5 * * * *" };
