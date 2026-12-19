// worker.js
// Recebe todas as visitas: os endereços /api/... executam as funções de cadastro e pagamento,
// /api/foto entrega as fotos dos produtos, e todo o resto entrega o site (a pasta public).

import { onRequestGet as configGet } from "./functions/api/config.js";
import { onRequestPost as criarPagamentoPost } from "./functions/api/criar-pagamento.js";
import { onRequestPost as webhookPost } from "./functions/api/webhook.js";

// Sites de onde o /api/foto aceita buscar imagens
const FOTOS_PERMITIDAS = ["http2.mlstatic.com"];

// Busca a foto do produto no servidor e entrega como se fosse do próprio site.
// Assim o Mercado Livre não bloqueia a imagem por estar dentro de outro site.
async function foto(request, ctx) {
  const alvo = new URL(request.url).searchParams.get("u") || "";
  let url;
  try {
    url = new URL(alvo);
  } catch {
    return new Response("Endereço inválido", { status: 400 });
  }
  if (url.protocol !== "https:" || !FOTOS_PERMITIDAS.includes(url.hostname))
    return new Response("Site não permitido", { status: 403 });

  const cache = caches.default;
  const chave = new Request(request.url, { method: "GET" });
  const guardada = await cache.match(chave);
  if (guardada) return guardada;

  const r = await fetch(url.toString(), {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      Accept: "image/avif,image/webp,image/png,image/*,*/*;q=0.8",
    },
    cf: { cacheEverything: true, cacheTtl: 604800 },
  });
  const tipo = r.headers.get("Content-Type") || "";
  if (!r.ok || !tipo.startsWith("image/"))
    return new Response("Foto indisponível", { status: 502 });

  const resposta = new Response(r.body, {
    headers: {
      "Content-Type": tipo,
      "Cache-Control": "public, max-age=604800",
    },
  });
  ctx.waitUntil(cache.put(chave, resposta.clone()));
  return resposta;
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/foto" && request.method === "GET") return foto(request, ctx);
    if (pathname === "/api/config" && request.method === "GET")
      return configGet({ request, env });
    if (pathname === "/api/criar-pagamento" && request.method === "POST")
      return criarPagamentoPost({ request, env });
    if (pathname === "/api/webhook" && request.method === "POST")
      return webhookPost({ request, env });

    if (pathname.startsWith("/api/")) return new Response("Não encontrado", { status: 404 });

    return env.ASSETS.fetch(request);
  },
};
