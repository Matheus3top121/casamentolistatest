// functions/api/config.js
// Diz ao site se a entrada está em modo de teste (grátis) e qual é o valor da taxa.
// Não expõe nenhuma chave secreta.

// Valores públicos (não são segredos). As variáveis do Cloudflare, se existirem, têm prioridade.
const URL_SUPABASE = "https://qmcvzswcxsxtsoptuolh.supabase.co";
const CHAVE_PUBLICA = "sb_publishable_u11vaAIEAz2A9NW5uz1gkw_nxumtsD1";
const TAXA_PADRAO = "5.00";

export async function onRequestGet({ env }) {
  return new Response(
    JSON.stringify({
      gratis: env.ENTRADA_GRATIS === "true",
      valor: Number((env.TAXA_INSCRICAO || TAXA_PADRAO)) || null,
    }),
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }
  );
}
