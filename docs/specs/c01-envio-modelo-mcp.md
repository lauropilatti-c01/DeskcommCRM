# Envio individual de modelo pelo MCP — candidato

A ferramenta `crm_enviar_modelo_meta` usa o servidor MCP do CRM e o mesmo handler de envio do Inbox. Não há servidor, tabela, cron ou campanha nova. Destino da mudança: núcleo do fork C01; efeito opt-in pela ferramenta humana. O atendimento comum e a criação de modelos mantêm seus contratos.

## Uso esperado pela atendente

1. Listar modelos em `crm_listar_modelos_meta` e escolher um aprovado, de categoria UTILITY ou MARKETING.
2. Pedir a prévia para uma conversa existente, com `conversation_id`, `nome`, `idioma`, `valores`, `chave_de_envio` e `confirmar:false`.
3. Conferir destinatário, canal de saída, mensagem completa, categoria e aviso de possível cobrança pela Meta. A prévia não envia nem reserva operação.
4. Após autorização específica para essa mensagem, confirmar os mesmos argumentos com o código retornado e `confirmar:true`.
5. Ler o recibo e abrir a conversa. `sent` significa aceitação do envio, não entrega ou leitura. Resultado incerto pede conferência; não trocar a chave para tentar novamente.

Primeira fatia: texto, cabeçalho textual, rodapé e botões estáticos; variáveis POSITIONAL e NAMED. Mídia, carrossel, botão com parâmetro variável, criação de contato/conversa, listas e fluxo de follow-up ficam fora. Um modelo novo precisa da aprovação da Meta antes de ser enviado. Criar modelo não autoriza enviá-lo. Permissão `meta_templates:write` não substitui `messages:write`.

## Regras técnicas e composição

- Catálogo marca a ferramenta `apenasHumano`; handler também recusa `ai_agent` e `ai_operator`. A chave deve estar ativa e ter `messages:write` e a concessão individual `meta_templates:send`. Sem vínculo `pessoa:`, apenas essa concessão de envio identifica a chave; conceder criação não concede envio. Sem `meta_templates:send`, a ferramenta não aparece na lista MCP.
- A consulta filtra organização em conversa, contato, sessão, espelho e chave. Recusa contato bloqueado, pessoal ou anonimizado; conexão deve ser oficial e estar operante. Nenhum envio por credencial de outro canal.
- `renderTemplatePreview` e `renderTemplateBody` são os helpers do Inbox. O HMAC reaproveita o emissor de confirmação existente e vincula organização, chave, destinatário, canal, modelo, categoria, componentes, valores e identificador de operação. Validade: janela atual e anterior de 30 min (até 60 min desde emissão).
- A assinatura usa domínio próprio de envio. Confirmação relê o estado; `beforeExternalSend`, apenas no contexto interno do handler, confere novamente antes do efeito. Mudança de destinatário/modelo ou bloqueio invalida a intenção anterior. O contexto interno `immediateOnly` impede enfileiramento: a linha nasce `sending`; canal/credencial indisponível vira falha, nunca envio posterior sem prévia válida.
- `comIdempotencia` usa a tabela existente e reserva antes do efeito. O novo consumidor exige reserva, retém operações em curso por 24 h e não repete automaticamente um resultado incerto. O comportamento padrão dos consumidores antigos permanece igual.
- A mesma chave com outro conteúdo recusa; chamadas concorrentes da mesma operação têm uma reserva vencedora. Recibo não persistido impede afirmar sucesso confirmado e mantém a reserva. O prazo não é garantia universal de exatamente uma entrega: após 24 h é uma operação nova, e novas mensagens exigem nova autorização.
- `sendMessageHandler` mantém as guardas existentes e registra na conversa; o controle de ritmo por token continua ativo. Auditoria MCP recebe identificadores, sem valores pessoais ou código de confirmação.

## Prova e limites

Testes cobrem prévia, confirmação alterada/vencida, categorias, parâmetros, isolamento, bloqueios, concorrência, erros de reserva/recibo e resultado incerto. O teste do handler real com transporte falso prova que a conferência interna pode impedir o POST externo. Sem envio real nesta implementação.

Checklist de operação: entrada pelo MCP/catálogo; saída e histórico em Inbox; auditoria pelo servidor MCP; erro ou envio incerto retorna ao operador, sem retentativa automática nem configuração da Marina. A conclusão no ar exige publicação pelo roteiro e prova autorizada no celular, separadas do teste local. A ferramenta não reconcilia compras nem coordena campanhas concorrentes; isso pertence às histórias comerciais já registradas.

Pré-requisito da entrega: comprovar zero chaves com `meta_templates:send` antes da liberação, conceder esse escopo apenas à chave de teste autorizada pelo roteiro e reler; após a prova, conceder individualmente às chaves humanas autorizadas. `messages:write` é exigido adicionalmente, mas pode já existir e não funciona como portão de liberação. Não acrescentar `mcp:write` amplo. A concessão de criação continua separada do escopo de envio. Falha comprovada antes do handler ou na conferência da prévia retorna `recusado`, com nenhum envio; falha ambígua mantém `incerto`. A deduplicação continua por chave: outra chave pode representar nova mensagem intencional, e não há bloqueio universal de repetição entre chaves. Resultado incerto exige reconciliação antes de qualquer novo envio.
