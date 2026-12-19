// functions/api/criar-pagamento.js
// Chamado pelo site quando o usuário logado clica em "Pagar taxa de inscrição".
// Cria a cobrança no Mercado Pago (Checkout Pro) e devolve o link de pagamento.

// Valores públicos (não são segredos). As variáveis do Cloudflare, se existirem, têm prioridade.
const URL_SUPABASE = "https://qmcvzswcxsxtsoptuolh.supabase.co";
const CHAVE_PUBLICA = "sb_publishable_u11vaAIEAz2A9NW5uz1gkw_nxumtsD1";
const TAXA_PADRAO = "5.00";

const json = (dados, status = 200) =>
  new Response(JSON.stringify(dados), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export async function onRequestPost({ request, env }) {
  try {
    // 1) Descobre QUEM é o usuário, a partir do login do Supabase enviado pelo site
    const auth = request.headers.get("Authorization") || "";
    const jwt = auth.replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ erro: "Faça login primeiro." }, 401);

    const uRes = await fetch(`${(env.SUPABASE_URL || URL_SUPABASE)}/auth/v1/user`, {
      headers: { apikey: (env.SUPABASE_PUBLISHABLE_KEY || CHAVE_PUBLICA), Authorization: `Bearer ${jwt}` },
    });
    if (!uRes.ok) return json({ erro: "Sessão inválida. Entre novamente." }, 401);
    const user = await uRes.json();

    // 2) Se já pagou, não cobra de novo
    const pRes = await fetch(
      `${(env.SUPABASE_URL || URL_SUPABASE)}/rest/v1/perfis?id=eq.${user.id}&select=pago`,
      { headers: { apikey: env.SUPABASE_SECRET_KEY } }
    );
    const perfis = await pRes.json();
    if (Array.isArray(perfis) && perfis[0]?.pago) return json({ jaPagou: true });

    // MODO TESTE: com a variável ENTRADA_GRATIS = true no Cloudflare, o acesso é liberado
    // sem cobrar. Apague essa variável antes de lançar de verdade.
    if (env.ENTRADA_GRATIS === "true") {
      const lib = await fetch(`${(env.SUPABASE_URL || URL_SUPABASE)}/rest/v1/perfis?id=eq.${user.id}`, {
        method: "PATCH",
        headers: {
          apikey: env.SUPABASE_SECRET_KEY,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({
          pago: true,
          pago_em: new Date().toISOString(),
          mp_payment_id: "teste-gratis",
        }),
      });
      if (!lib.ok) return json({ erro: "Não foi possível liberar o acesso de teste." }, 500);
      return json({ jaPagou: true });
    }

    // 3) Cria a cobrança no Mercado Pago
    const valor = Number((env.TAXA_INSCRICAO || TAXA_PADRAO));
    if (!valor || valor <= 0) return json({ erro: "Valor da taxa não configurado." }, 500);

    const origem = new URL(request.url).origin;
    const volta = `${origem}/?pagamento=retorno`; // o site abre o painel dos noivos sozinho

    const mpRes = await fetch("https://api.mercadopago.com/checkout/preferences", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        items: [
          {
            id: "inscricao",
            title: "Taxa de inscrição",
            quantity: 1,
            unit_price: valor,
            currency_id: "BRL",
          },
        ],
        payer: { email: user.email },
        external_reference: user.id, // é assim que o webhook sabe quem pagou
        notification_url: `${origem}/api/webhook`,
        back_urls: { success: volta, pending: volta, failure: volta },
        auto_return: "approved",
      }),
    });

    const mp = await mpRes.json();
    if (!mpRes.ok || !mp.init_point) {
      console.log("Erro Mercado Pago:", JSON.stringify(mp));
      return json({ erro: "Não foi possível criar o pagamento." }, 502);
    }

    return json({ url: mp.init_point });
  } catch (e) {
    console.log("Erro criar-pagamento:", e);
    return json({ erro: "Erro inesperado." }, 500);
  }
}
