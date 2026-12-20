// worker.js
// Recebe todas as visitas:
//   /api/registrar  grava presentes, recados e confirmações de presença dos convidados e avisa os noivos por e-mail
//   /api/foto       entrega as fotos dos produtos do Mercado Livre
//   /api/config, /api/criar-pagamento, /api/webhook  cadastro e pagamento da inscrição
// Todo o resto entrega o site (a pasta public).

import { onRequestGet as configGet } from "./functions/api/config.js";
import { onRequestPost as criarPagamentoPost } from "./functions/api/criar-pagamento.js";
import { onRequestPost as webhookPost } from "./functions/api/webhook.js";

const json = (dados, status = 200) =>
  new Response(JSON.stringify(dados), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

// ---------- Fotos dos produtos ----------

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
    headers: { Accept: "image/avif,image/webp,image/png,image/*,*/*;q=0.8" },
    cf: { cacheEverything: true, cacheTtl: 604800 },
  });
  const tipo = r.headers.get("Content-Type") || "";
  if (!r.ok || !tipo.startsWith("image/"))
    return new Response("Foto indisponível", { status: 502 });

  const resposta = new Response(r.body, {
    headers: { "Content-Type": tipo, "Cache-Control": "public, max-age=604800" },
  });
  ctx.waitUntil(cache.put(chave, resposta.clone()));
  return resposta;
}

// ---------- Presentes, recados e presenças dos convidados ----------

const URL_SUPABASE_PADRAO = "https://aqzhzwuftfywzufkoewe.supabase.co";
const FORMAS = ["Pix", "Loja online", "Combinar com os noivos"];

const texto = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const textoLongo = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const brl = (n) => Number(n).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function supa(env) {
  const base = (env.SUPABASE_URL || URL_SUPABASE_PADRAO) + "/rest/v1/";
  const chave = env.SUPABASE_SECRET_KEY;
  return async (caminho, opcoes = {}) => {
    const r = await fetch(base + caminho, {
      ...opcoes,
      headers: {
        apikey: chave,
        "Content-Type": "application/json",
        Prefer: "return=representation",
        ...(opcoes.headers || {}),
      },
    });
    const corpo = await r.text();
    let dados = null;
    try {
      dados = corpo ? JSON.parse(corpo) : null;
    } catch {}
    if (!r.ok) throw new Error(`Supabase ${r.status}: ${corpo.slice(0, 200)}`);
    return dados;
  };
}

// Envia o aviso por e-mail (Resend). Se a chave não estiver configurada, não faz nada.
async function avisar(env, db, assunto, mensagem) {
  try {
    if (!env.RESEND_API_KEY) return;
    let destino = env.EMAIL_AVISO || "";
    if (!destino) {
      const s = await db("site?id=eq.1&select=dono_email");
      destino = (s && s[0] && s[0].dono_email) || "";
    }
    if (!destino) return;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: env.EMAIL_REMETENTE || "Lista de Presentes <onboarding@resend.dev>",
        to: destino.split(",").map((e) => e.trim()).filter(Boolean),
        subject: assunto,
        text: mensagem,
      }),
    });
    if (!r.ok) console.log("Erro ao enviar e-mail:", r.status, await r.text());
  } catch (e) {
    console.log("Erro ao enviar e-mail:", e);
  }
}

async function registrar(request, env, ctx) {
  if (!env.SUPABASE_SECRET_KEY) return json({ erro: "Servidor sem a chave do Supabase." }, 500);
  let b;
  try {
    b = await request.json();
  } catch {
    return json({ erro: "Dados inválidos." }, 400);
  }
  const db = supa(env);
  const site = new URL(request.url).origin;

  try {
    if (b.tipo === "presente") {
      const convidado = texto(b.convidado, 80);
      const presenteId = Number(b.presente_id);
      const cotas = Math.floor(Number(b.cotas) || 1);
      const forma = FORMAS.includes(b.forma) ? b.forma : null;
      const mensagem = textoLongo(b.mensagem, 400);
      const id = /^r\d{10,16}$/.test(String(b.id || "")) ? b.id : "r" + Date.now();
      if (convidado.length < 3) return json({ erro: "Digite o seu nome completo." }, 400);
      if (!forma) return json({ erro: "Forma de pagamento inválida." }, 400);
      if (!(cotas >= 1 && cotas <= 50)) return json({ erro: "Quantidade inválida." }, 400);

      const s = await db("site?id=eq.1&select=dados");
      const dados = (s && s[0] && s[0].dados) || {};
      const presente = (dados.gifts || []).find((g) => Number(g.id) === presenteId);
      if (!presente) return json({ erro: "Esse presente não está mais na lista. Atualize a página." }, 409);

      const dados_ = await db(`registros?presente_id=eq.${presenteId}&select=cotas`);
      const usadas = (dados_ || []).reduce((t, r) => t + (r.cotas || 0), 0);
      const totalCotas = Math.max(1, Number(presente.cot) || 1);
      if (usadas + cotas > totalCotas)
        return json({ erro: "Esse presente acabou de ser escolhido por outra pessoa. Escolha outro." }, 409);

      const valor = Math.round((Number(presente.p) / totalCotas) * cotas * 100) / 100;
      await db("registros", {
        method: "POST",
        body: JSON.stringify({
          id,
          convidado,
          presente_id: presenteId,
          presente_nome: texto(presente.n, 120),
          cotas,
          valor,
          forma,
          mensagem,
        }),
      });

      ctx.waitUntil(
        avisar(
          env,
          db,
          `🎁 ${convidado} deu um presente: ${presente.n}`,
          [
            `${convidado} registrou um presente na lista de vocês!`,
            "",
            `Presente: ${presente.n}${totalCotas > 1 ? ` (${cotas} de ${totalCotas} cotas)` : ""}`,
            `Valor: ${brl(valor)}`,
            `Forma de pagamento: ${forma}`,
            mensagem ? `Recado: "${mensagem}"` : "",
            "",
            forma === "Pix" ? "Confira no app do banco se o Pix caiu e marque como confirmado no painel." : "",
            `Painel dos noivos: ${site}/#admin`,
          ]
            .filter((l, i, a) => l !== "" || a[i - 1] !== "")
            .join("\n")
        )
      );
      return json({ ok: true });
    }

    if (b.tipo === "recado") {
      const nome = texto(b.nome, 80);
      const msg = textoLongo(b.texto, 400);
      if (nome.length < 3) return json({ erro: "Digite o seu nome." }, 400);
      if (msg.length < 3) return json({ erro: "Escreva uma mensagem com pelo menos 3 letras." }, 400);
      await db("recados", { method: "POST", body: JSON.stringify({ nome, texto: msg }) });
      return json({ ok: true });
    }

    if (b.tipo === "presenca") {
      const nome = texto(b.nome, 80);
      const vai = b.vai === true;
      const pessoas = vai ? Math.min(20, Math.max(1, Math.floor(Number(b.pessoas) || 1))) : 0;
      const contato = String(b.contato || "").replace(/\D/g, "").slice(0, 11);
      const obs = textoLongo(b.obs, 400);
      if (nome.length < 3) return json({ erro: "Digite o seu nome completo." }, 400);
      await db("presencas", { method: "POST", body: JSON.stringify({ nome, vai, pessoas, contato, obs }) });

      ctx.waitUntil(
        avisar(
          env,
          db,
          vai ? `✅ ${nome} confirmou presença (${pessoas} ${pessoas === 1 ? "pessoa" : "pessoas"})` : `${nome} não poderá ir`,
          [
            vai ? `${nome} confirmou presença no casamento!` : `${nome} avisou que não poderá ir ao casamento.`,
            vai ? `Pessoas: ${pessoas}` : "",
            contato ? `WhatsApp: ${contato}` : "",
            obs ? `Observação: "${obs}"` : "",
            "",
            `Veja todas as respostas no painel, aba Presença: ${site}/#admin`,
          ]
            .filter(Boolean)
            .join("\n")
        )
      );
      return json({ ok: true });
    }

    return json({ erro: "Tipo de registro desconhecido." }, 400);
  } catch (e) {
    console.log("Erro em /api/registrar:", e);
    return json({ erro: "Não foi possível registrar agora. Tente de novo em instantes." }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/registrar" && request.method === "POST") return registrar(request, env, ctx);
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
