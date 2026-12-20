// Worker da lista de presentes (Cloudflare) — mesma lógica da versão PHP da HostGator.
// Rotas: /api/config, /api/foto, /api/criar-pagamento, /api/webhook-mp.
// O resto (index.html) vem dos arquivos estáticos do Worker (binding ASSETS).
//
// Variáveis (Settings > Variables and Secrets):
//   SUPABASE_URL          ex.: https://aqzhzwuftfywzufkoewe.supabase.co
//   SUPABASE_SERVICE_KEY  (Secret) chave secret/service_role do Supabase
//   MP_ACCESS_TOKEN       (Secret) Access Token de produção do Mercado Pago
//   GRATIS, VALOR         opcionais, só reserva (o normal é a tabela "config" do Supabase)

// Chave pública do Supabase (a mesma do site). Usada só para conferir o login.
const SUPABASE_PUBLICA = "sb_publishable_swb-dDZX1DnKd_dZwjAwqA_AgNgEnJs";

// Aceita os nomes de variável mais comuns, caso o Worker antigo use outro nome
function lerEnv(env) {
  const pega = (...nomes) => { for (const n of nomes) if (env[n]) return String(env[n]).trim(); return ""; };
  return {
    ...env,
    SUPABASE_URL: pega("SUPABASE_URL") || "https://aqzhzwuftfywzufkoewe.supabase.co",
    SUPABASE_SERVICE_KEY: pega("SUPABASE_SERVICE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_SECRET", "SERVICE_ROLE_KEY", "SUPABASE_KEY"),
    MP_ACCESS_TOKEN: pega("MP_ACCESS_TOKEN", "MERCADO_PAGO_ACCESS_TOKEN", "MERCADOPAGO_ACCESS_TOKEN", "MP_TOKEN", "ACCESS_TOKEN"),
  };
}

const json = (d, status = 200) =>
  new Response(JSON.stringify(d), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const supa = (env, metodo, caminho, corpo, extra = {}) =>
  fetch(env.SUPABASE_URL.replace(/\/$/, "") + caminho, {
    method: metodo,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: "Bearer " + env.SUPABASE_SERVICE_KEY,
      "Content-Type": "application/json",
      ...extra,
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });

async function lerConfig(env) {
  const c = {
    gratis: String(env.GRATIS ?? "false").toLowerCase() === "true",
    valor: Number(env.VALOR ?? 30) || 30,
  };
  try {
    const r = await supa(env, "GET", "/rest/v1/config?select=gratis,valor&id=eq.1");
    if (r.ok) {
      const d = await r.json();
      if (d[0]) {
        if (d[0].gratis != null) c.gratis = !!d[0].gratis;
        if (Number(d[0].valor) > 0) c.valor = Number(d[0].valor);
      }
    }
  } catch {}
  return c;
}

async function jaPago(env, uid) {
  const r = await supa(env, "GET", "/rest/v1/perfis?select=pago&id=eq." + encodeURIComponent(uid));
  if (!r.ok) return false;
  const d = await r.json();
  return !!(d[0] && d[0].pago);
}

async function marcarPago(env, uid) {
  const r = await supa(env, "PATCH", "/rest/v1/perfis?id=eq." + encodeURIComponent(uid), { pago: true }, { Prefer: "return=representation" });
  if (r.ok && (await r.json()).length > 0) return true;
  const r2 = await supa(env, "POST", "/rest/v1/perfis", { id: uid, pago: true }, { Prefer: "return=minimal" });
  return r2.ok;
}

async function foto(request, url, ctx) {
  const u = (url.searchParams.get("u") || "").trim();
  if (!/^https:\/\/http2\.mlstatic\.com\/[A-Za-z0-9._~%\/-]+$/.test(u)) return new Response("link inválido", { status: 400 });
  const cache = caches.default;
  const chave = new Request(url.toString(), { method: "GET" });
  const emCache = await cache.match(chave);
  if (emCache) return emCache;
  const r = await fetch(u, { headers: { Accept: "image/*", "User-Agent": "Mozilla/5.0" }, redirect: "manual" });
  const tipo = r.headers.get("Content-Type") || "";
  if (r.status !== 200 || !tipo.startsWith("image/")) return new Response("foto indisponível", { status: 502 });
  const resp = new Response(r.body, {
    headers: { "Content-Type": tipo, "Cache-Control": "public, max-age=604800", "X-Content-Type-Options": "nosniff" },
  });
  ctx.waitUntil(cache.put(chave, resp.clone()));
  return resp;
}

async function criarPagamento(request, env, url) {
  if (request.method !== "POST") return json({ erro: "Método não permitido" }, 405);
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
  if (!m) return json({ erro: "Faça login novamente." }, 401);
  const ru = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1/user", {
    headers: { apikey: SUPABASE_PUBLICA, Authorization: "Bearer " + m[1] },
  });
  const user = ru.ok ? await ru.json() : null;
  if (!user || !user.id) return json({ erro: "Sessão expirada. Clique em \"Sair desta conta\" e entre de novo." }, 401);
  if (!env.SUPABASE_SERVICE_KEY) return json({ erro: "Falta a variável SUPABASE_SERVICE_KEY no Cloudflare (chave secret do Supabase)." }, 500);
  if (!env.MP_ACCESS_TOKEN) return json({ erro: "Falta a variável MP_ACCESS_TOKEN no Cloudflare (Access Token do Mercado Pago)." }, 500);

  if (await jaPago(env, user.id)) return json({ jaPagou: true });
  const conf = await lerConfig(env);
  if (conf.gratis) {
    return (await marcarPago(env, user.id))
      ? json({ jaPagou: true })
      : json({ erro: "Não foi possível liberar o acesso agora. Tente de novo." }, 500);
  }

  const base = url.origin;
  const rp = await fetch("https://api.mercadopago.com/checkout/preferences", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.MP_ACCESS_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{ title: "Taxa de inscrição - Lista de Presentes", quantity: 1, currency_id: "BRL", unit_price: Math.round(conf.valor * 100) / 100 }],
      payer: { email: user.email || "" },
      external_reference: user.id,
      back_urls: { success: base + "/?pagamento=retorno", pending: base + "/?pagamento=retorno", failure: base + "/?pagamento=retorno" },
      auto_return: "approved",
      notification_url: base + "/api/webhook-mp",
      statement_descriptor: "LISTA PRESENTES",
    }),
  });
  const d = rp.ok ? await rp.json() : null;
  if (d && d.init_point) return json({ url: d.init_point });
  return json({ erro: "Não foi possível iniciar o pagamento. Tente novamente em instantes." }, 502);
}

async function webhook(request, env, url) {
  let corpo = {};
  try { corpo = await request.json(); } catch {}
  const q = url.searchParams;
  const tipo = corpo.type || corpo.topic || q.get("type") || q.get("topic") || "";
  const id = String((corpo.data && corpo.data.id) || q.get("data.id") || q.get("data_id") || q.get("id") || "");
  if (tipo !== "payment" || !/^\d+$/.test(id)) return json({ ok: true });

  const r = await fetch("https://api.mercadopago.com/v1/payments/" + id, {
    headers: { Authorization: "Bearer " + env.MP_ACCESS_TOKEN },
  });
  if (!r.ok) return json({ ok: false }, 500); // o Mercado Pago tenta de novo
  const p = await r.json();
  const uid = String(p.external_reference || "");
  const conf = await lerConfig(env);
  if (p.status === "approved" && /^[0-9a-f-]{36}$/i.test(uid) && Number(p.transaction_amount || 0) >= conf.valor) {
    if (!(await marcarPago(env, uid))) return json({ ok: false }, 500);
  }
  return json({ ok: true });
}

// Mostra só se cada peça está configurada (nunca mostra as chaves)
async function diagnostico(env, original) {
  const r = { variaveis_no_cloudflare: Object.keys(original).filter((k) => typeof original[k] === "string").sort() };
  r.chave_secret_supabase = env.SUPABASE_SERVICE_KEY ? "ok" : "FALTANDO";
  r.token_mercado_pago = env.MP_ACCESS_TOKEN ? "ok" : "FALTANDO";
  try {
    const t = await supa(env, "GET", "/rest/v1/config?select=gratis,valor&id=eq.1");
    r.tabela_config = t.ok ? await t.json() : "erro " + t.status + " (rodou o SQL? chave secret certa?)";
    const q = await supa(env, "GET", "/rest/v1/perfis?select=id&limit=1");
    r.tabela_perfis = q.ok ? "ok" : "erro " + q.status;
  } catch (e) { r.supabase = "sem conexão"; }
  if (env.MP_ACCESS_TOKEN) {
    const m = await fetch("https://api.mercadopago.com/users/me", { headers: { Authorization: "Bearer " + env.MP_ACCESS_TOKEN } });
    r.mercado_pago = m.ok ? "ok" : "erro " + m.status + " (token inválido?)";
  }
  return r;
}

export default {
  async fetch(request, envOriginal, ctx) {
    const env = lerEnv(envOriginal);
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/$/, "");
    try {
      if (p === "/api/config") return json(await lerConfig(env));
      if (p === "/api/diagnostico") return json(await diagnostico(env, envOriginal));
      if (p === "/api/foto") return await foto(request, url, ctx);
      if (p === "/api/criar-pagamento") return await criarPagamento(request, env, url);
      if (p === "/api/webhook-mp") return await webhook(request, env, url);
    } catch (e) {
      return json({ erro: "Erro no servidor. Tente de novo." }, 500);
    }
    return env.ASSETS.fetch(request);
  },
};
