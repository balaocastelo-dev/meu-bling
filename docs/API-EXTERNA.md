# API externa — conectar outros sistemas e agentes de IA (desde 24/10/2026)

Tela: **Configurações → API e integrações** (`www.balao.info/sistema/configuracoes/api`), **só ADMIN**.

## Como funciona
- Cada sistema ou agente ganha uma **chave** (`mb_` + 48 caracteres). A chave aparece **uma vez** ao criar; no banco fica só o hash.
- Por chave, o ADMIN escolhe o nível em cada área: **Nada · Ler · Gravar (inclui ler) · Total (inclui excluir)**.
  Áreas: clientes, produtos/estoque, vendas/orçamentos, compras, OS, financeiro (inclui baixas, estornos, transferências, conciliação e sincronizar Open Finance), notas fiscais, comissões/metas, relatórios (só leitura), mensagens (WhatsApp/e-mail), cadastros auxiliares, **auditoria e saúde do sistema** (só leitura), **avisos dos bots** (`avisos_bots`: leitura lista, gravação publica). Botão **"Liberar tudo"** no formulário da chave.
- A chave usa **as mesmas rotas `/api/v1`** das telas (contrato em `API.md`). GET = ler; POST/PUT = gravar; DELETE = total. **Ações sem volta também exigem total:** cancelar NF, inutilizar numeração e pagar comissões.
- **Nunca** abrem para chave: usuários, login/senha, as próprias chaves/webhooks, certificado, SMTP, logo, alterar empresa, configurações, criar/alterar situações e transições, Bling, ligar/desligar banco no Open Finance, conectar/desconectar WhatsApp, catálogo do site. Rota fora das áreas = fechada.
- **Varredura (desde 24/10/2026):** 194 endpoints documentados cobrem todas as rotas abertas para chave. O teste `testes/api-cobertura.ts` reprova rota nova aberta sem documentação, e endpoint documentado que não existe.
- Opções por chave: validade, IPs liberados, limite por minuto (padrão 120; acima → 429), desativar, gerar nova chave (a antiga morre na hora), "permitir na URL" (só para o conector do claude.ai).
- A chave age em nome do ADMIN que a criou; a auditoria e o quadro de acontecimentos do dashboard mostram **"API: <nome>"** ou **"Agente de IA (MCP): <nome>"**.
- Toda chamada fica no **Registro de chamadas** (30 dias): método, rota, status, tempo, IP, motivo da recusa.

## Como chamar
```
X-API-Key: mb_...                 (ou Authorization: Bearer mb_...)
Base: https://www.balao.info/sistema/api/v1
GET  /externo/eu                   quem sou eu e o que posso
GET  /externo/openapi.json         OpenAPI 3.1 só com o que a chave pode (Postman, n8n, GPT Actions)
GET  /externo/buscar?q=            busca geral: clientes, produtos, vendas, OS e notas (nas áreas liberadas)
GET  /externo/resumo?data=         resumo do dia: vendas, orçamentos, OS abertas/atrasadas, financeiro, estoque baixo
POST /mcp                          servidor MCP (agentes de IA)
POST /mcp/mb_...                   MCP com a chave na URL (precisa de "permitir na URL")
```

## Agentes de IA (MCP)
Transporte Streamable HTTP sem sessão, respostas JSON. Ferramentas (filtradas pelas permissões da chave):
`listar_endpoints`, `consultar` (GET), `gravar` (POST/PUT), `excluir`, `buscar`, `resumo_do_dia`, `buscar_clientes`, `criar_cliente`, `historico_do_cliente`, `buscar_produtos`, `estoque_do_produto`, `listar_vendas`, `ver_venda`, `criar_venda`, `mudar_situacao`, `listar_ordens_servico`, `ver_ordem_servico`, `abrir_ordem_servico`, `resumo_financeiro`, `contas_a_receber`, `contas_a_pagar`, `contas_financeiras`, `baixar_conta`, `situacoes`, `formas_pagamento`, `vendedores_e_tecnicos`, `enviar_whatsapp`.
Cada ferramenta chama a própria API com a mesma chave — permissões, limite e registro valem igual.

- Claude Code: `claude mcp add --transport http meu-bling https://www.balao.info/sistema/api/v1/mcp --header "X-API-Key: mb_..."`
- Claude Desktop/Cursor: `{"mcpServers":{"meu-bling":{"type":"http","url":".../api/v1/mcp","headers":{"X-API-Key":"mb_..."}}}}`
- claude.ai (conector personalizado): `.../api/v1/mcp/mb_...` (ligar "permitir na URL").
- ChatGPT (GPT Actions): importar `.../externo/openapi.json`, autenticação por cabeçalho `X-API-Key`.

## Avisos dos bots (mural e pop-up)

Área da chave: **`avisos_bots`**. Na tela Configurações → API e integrações, ao criar ou editar a chave, a linha **Avisos dos bots** oferece Nada, Ler, Gravar e Total. **Ler** (`LEITURA`) lista; **Gravar** (`GRAVACAO`) publica e inclui a leitura. Dispensar e arquivar não abrem para chave — só o ADMIN logado na tela.

```
POST /avisos-bots
X-API-Key: mb_...     (ou Authorization: Bearer mb_... ; ou JWT de um ADMIN)
Content-Type: application/json

{
  "titulo": "Campanha pausada",          // obrigatório, 1–160
  "texto": "Sem verba hoje.",            // obrigatório, 1–4000 (quebra de linha é preservada)
  "nivel": "aviso",                      // opcional: info | aviso | urgente (padrão aviso)
  "origem": "Google Ads",                // opcional, até 80 (padrão "Bot")
  "link": "https://ads.google.com",      // opcional: http://, https:// ou caminho /interno
  "popup": true,                         // opcional, padrão true
  "expiraEm": "2026-12-31T23:59:00.000Z" // opcional, ISO
}
```

Resposta `201` com o aviso criado. `GET /avisos-bots` devolve `{ data, pendentes }`, ativos e não expirados, ordem urgente → aviso → info e mais recentes primeiro, com `dispensado` para o administrador da chave. `?historico=1` inclui arquivados e expirados. `?somentePendentes=1` tira os já dispensados.

O pop-up abre só para perfil `ADMIN`. "Entendi / Dispensar" grava a dispensa naquele `usuarioId` e o aviso continua no mural para os outros administradores.

## Webhooks de saída
O MEU BLING faz POST JSON nos endereços cadastrados quando acontece: `venda.criada`, `venda.alterada`, `situacao.alterada`, `compra.criada`, `os.criada`, `os.orcamento`, `nfe.autorizada`, `nfe.cancelada`, `conta.recebida`, `conta.paga` (ou todos).
- Corpo: `{ evento, quando, sistema, origem, dados: { ...ids, resumo (venda/os/nota/conta), recurso: "/vendas/123" } }`
- Cabeçalhos: `X-MeuBling-Evento`, `X-MeuBling-Entrega`, `X-MeuBling-Assinatura: sha256=<HMAC-SHA256 do corpo com o segredo>`.
- Resposta 2xx = entregue; senão novas tentativas em 1 min, 5 min, 30 min e 2 h. Botões: enviar teste, últimas entregas, reenviar, ver/gerar segredo.

## Técnico
- Tabelas: `ChaveApi`, `LogApi`, `WebhookSaida`, `EntregaWebhook` (aplicadas pelo `prisma db push` na subida do container).
- Código: `apps/api/src/modules/api-externa/` (`recursos.ts` catálogo e regras, `externo.ts` busca e resumo, `chaves.ts`, `webhooks.ts`, `openapi.ts`, `mcp.ts`, `routes.ts`); autenticação da chave em `plugins/auth.ts`; limite por chave em `app.ts`.
- Rotas da tela: `/api-externa/*` (só ADMIN). Tela: `apps/web/src/pages/configuracoes/ApiIntegracoes.tsx` + `api/`.
- Testes: `apps/api/testes/api-externa.ts` (112 verificações) e `apps/api/testes/api-cobertura.ts` (varredura), os dois no `npm test`.
