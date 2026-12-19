// functions/api/webhook.js
// O Mercado Pago chama este endereço quando um pagamento muda de status.
// Aqui NÃO confiamos no aviso: consultamos o pagamento direto no Mercado Pago
// e só então liberamos o acesso no Supabase.

// Valores públicos (não são segredos). As variáveis do Cloudflare, se existirem, têm prioridade.
const URL_SUPABASE = "https://qmcvzswcxsxtsoptuolh.supabase.co";
const CHAVE_PUBLICA = "sb_publishable_u11vaAIEAz2A9NW5uz1gkw_nxumtsD1";
const TAXA_PADRAO = "5.00";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ok = (msg = "ok") => new Response(msg, { status: 200 });

async function assinaturaValida(request, dataId, segredo) {
  const header = request.headers.get("x-signature") || "";
  const requestId = request.headers.get("x-request-id") || "";
  const partes = Object.fromEntries(
    header.split(",").map((p) => p.trim().split("=").map((s) => s.trim()))
  );
  if (!partes.ts || !partes.v1) return false;

  const manifesto = `id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${partes.ts};`;
  const chave = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(segredo),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", chave, new TextEncoder().encode(manifesto));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === partes.v1;
}

export async function onRequestPost({ request, env }) {
  const url = new URL(request.url);

  let corpo = {};
  try {
    corpo = await request.json();
  } catch {}

  const tipo = corpo.type || url.searchParams.get("type") || url.searchParams.get("topic");
  const paymentId =
    corpo?.data?.id || url.searchParams.get("data.id") || url.searchParams.get("id");

  // Só nos interessam avisos de pagamento
  if (tipo !== "payment" || !paymentId) return ok("ignorado");

  // Confere a assinatura (se você cadastrou o segredo no Cloudflare)
  if (env.MP_WEBHOOK_SECRET) {
    const idAssinado = url.searchParams.get("data.id") || paymentId;
    if (!(await assinaturaValida(request, idAssinado, env.MP_WEBHOOK_SECRET))) {
      return new Response("assinatura inválida", { status: 401 });
    }
  }

  // Consulta o pagamento direto no Mercado Pago
  const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
  });
  if (!mpRes.ok) return ok("pagamento não encontrado"); // ex.: aviso de teste com id falso
  const pagamento = await mpRes.json();

  if (pagamento.status !== "approved") return ok("ainda não aprovado");

  const usuarioId = pagamento.external_reference;
  if (!UUID.test(usuarioId || "")) return ok("referência inválida");

  // Confere se o valor pago cobre a taxa
  if (Number(pagamento.transaction_amount) < Number((env.TAXA_INSCRICAO || TAXA_PADRAO))) {
    console.log("Valor pago menor que a taxa:", pagamento.id);
    return ok("valor insuficiente");
  }

  // Libera o acesso no Supabase
  const up = await fetch(`${(env.SUPABASE_URL || URL_SUPABASE)}/rest/v1/perfis?id=eq.${usuarioId}`, {
    method: "PATCH",
    headers: {
      apikey: env.SUPABASE_SECRET_KEY, // chaves novas (sb_secret_...) vão só no apikey
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      pago: true,
      pago_em: new Date().toISOString(),
      mp_payment_id: String(pagamento.id),
    }),
  });

  if (!up.ok) {
    console.log("Erro ao atualizar Supabase:", await up.text());
    return new Response("erro ao liberar", { status: 500 }); // o Mercado Pago tenta de novo
  }

  return ok("liberado");
}
