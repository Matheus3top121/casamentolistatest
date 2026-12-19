// worker.js
// Recebe todas as visitas: os endereços /api/... executam as funções de cadastro e pagamento,
// e todo o resto entrega o site (a pasta public).

import { onRequestGet as configGet } from "./functions/api/config.js";
import { onRequestPost as criarPagamentoPost } from "./functions/api/criar-pagamento.js";
import { onRequestPost as webhookPost } from "./functions/api/webhook.js";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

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
