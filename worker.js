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

// ---------- Ler um link de produto (Mercado Livre) e devolver foto, nome e preço ----------

const PAGINAS_PERMITIDAS = ["meli.la", "mercadolivre.com.br", "mercadolibre.com", "mercadolivre.com"];
const hostPermitido = (h) => PAGINAS_PERMITIDAS.some((d) => h === d || h.endsWith("." + d));

const CABECALHOS_NAVEGADOR = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "pt-BR,pt;q=0.9",
};

const jsonResp = (dados, status = 200) =>
  new Response(JSON.stringify(dados), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const desescapar = (s) =>
  String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\\u002F/gi, "/")
    .trim();

function meta(html, nome) {
  const re1 = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${nome}["'][^>]*content=["']([^"']+)`, "i");
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name|itemprop)=["']${nome}["']`, "i");
  const m = html.match(re1) || html.match(re2);
  return m ? desescapar(m[1]) : "";
}

function lerProduto(html) {
  let img = meta(html, "og:image") || meta(html, "twitter:image");
  let nome = meta(html, "og:title") || meta(html, "twitter:title");
  let preco = meta(html, "price") || meta(html, "product:price:amount") || meta(html, "og:price:amount");

  // Dados estruturados (JSON-LD), quando existirem
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const lista = [].concat(JSON.parse(m[1]));
      for (const d of lista) {
        const p = d && (d["@type"] === "Product" ? d : (d["@graph"] || []).find((x) => x["@type"] === "Product"));
        if (!p) continue;
        if (!nome && p.name) nome = p.name;
        if (!img && p.image) img = [].concat(p.image)[0];
        const of = [].concat(p.offers || [])[0];
        if (!preco && of) preco = of.price || of.lowPrice || "";
      }
    } catch {}
  }

  // Último recurso: primeira foto de produto do Mercado Livre que aparecer na página
  if (!img) {
    const m = html.match(/https:\/\/http2\.mlstatic\.com\/D_[A-Za-z0-9_]*?NP_[0-9A-Za-z_-]+-[A-Z]\.(?:webp|jpg|jpeg|png)/);
    if (m) img = m[0];
  }
  if (!preco) {
    const m = html.match(/"price"\s*:\s*([0-9]+(?:\.[0-9]+)?)/);
    if (m) preco = m[1];
  }

  nome = desescapar(nome)
    .replace(/\s*[|–-]\s*Mercado (Livre|Libre).*$/i, "")
    .replace(/\s*-\s*R\$\s*[\d.,]+.*$/i, "")
    .trim();
  const precoNum = Number(String(preco).replace(/[^\d.,]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
  return {
    img: desescapar(img),
    nome,
    preco: precoNum > 0 ? Math.round(precoNum * 100) / 100 : null,
  };
}

async function produto(request) {
  const alvo = new URL(request.url).searchParams.get("u") || "";
  let url;
  try {
    url = new URL(alvo);
  } catch {
    return jsonResp({ erro: "Link inválido." }, 400);
  }
  if (url.protocol !== "https:" || !hostPermitido(url.hostname))
    return jsonResp({ erro: "Por enquanto só funciona com links do Mercado Livre." }, 400);

  // Segue os redirecionamentos (ex.: meli.la -> página do produto), sempre conferindo o site
  let resp;
  for (let i = 0; i < 6; i++) {
    resp = await fetch(url.toString(), { headers: CABECALHOS_NAVEGADOR, redirect: "manual" });
    const prox = resp.status >= 300 && resp.status < 400 && resp.headers.get("Location");
    if (!prox) break;
    url = new URL(prox, url);
    if (url.protocol !== "https:" || !hostPermitido(url.hostname))
      return jsonResp({ erro: "O link levou para um site não permitido." }, 400);
  }
  if (!resp.ok) return jsonResp({ erro: `A loja recusou o acesso (${resp.status}).`, final: url.toString() }, 502);

  const html = (await resp.text()).slice(0, 2_000_000);
  const dados = lerProduto(html);
  if (!dados.img && !dados.nome)
    return jsonResp({ erro: "Não encontramos os dados do produto nessa página.", final: url.toString() }, 404);
  return jsonResp({ ...dados, final: url.toString() });
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/foto" && request.method === "GET") return foto(request, ctx);
    if (pathname === "/api/produto" && request.method === "GET") return produto(request);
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
