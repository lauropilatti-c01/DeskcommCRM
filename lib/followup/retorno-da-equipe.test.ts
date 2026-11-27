import { describe, expect, it, vi } from "vitest";

import {
  avisoDaPassagem,
  blocoDoRetornoDaEquipe,
  classificarResposta,
  concluirPassagemCombinada,
  conferirRetornoDaEquipeNoEnvio,
  decisaoDaResposta,
  marcaValida,
  mesmoPedido,
  modoPelaJanela,
  perguntaDaPassagem,
  resolverPessoa,
  type MarcaDoRetorno,
  type MensagemDoRetorno,
  type PedidoDaEquipe,
} from "./retorno-da-equipe";
import { situacaoDoRetorno, statusDaPromessaNaFila } from "./retorno";

const H = 3_600_000;
// 18/11/2026 10:00 em Brasília (13:00 UTC).
const AGORA = new Date("2026-11-18T13:00:00Z");
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AGENTE = ID(50);
const pedido = (p: Partial<PedidoDaEquipe> = {}): PedidoDaEquipe => ({
  pedido_id: ID(70),
  conversation_id: ID(3),
  pedido_por_user_id: ID(8),
  substitui_pedido_id: null,
  pedido_por_nome: "Maria",
  o_que_perguntar: "se olhou os planos com a família",
  transferir_para_user_id: "11111111-1111-4111-8111-111111111111",
  transferir_para_nome: "Priscila Lopes",
  modo: "agente",
  agente_id: AGENTE,
  modelo: null,
  agendado_em: new Date(+AGORA - 20 * H).toISOString(),
  ...p,
});
const linha = (r: Record<string, unknown> = {}) => ({
  status: "ai_handling",
  assignee_kind: "ai",
  assigned_to_user_id: null,
  silenciada: false,
  last_inbound_at: new Date(+AGORA - 22 * H).toISOString(),
  channel_session_id: "22222222-2222-4222-8222-222222222222",
  phone_number: "5511999990000",
  is_blocked: false,
  ai_opt_out: false,
  force_human: false,
  is_anonymized: false,
  is_merged_into: null,
  lead_id: "lead",
  lead_status: "open",
  produto_chave: "petrobras",
  agente_ativo: true,
  pedido_cancelado: false,
  ...r,
});
const escopo = { organizationId: "org", contactId: "c", conversationId: ID(3) };
const db = (r: Record<string, unknown> | null) => ({ query: vi.fn(async () => ({ rows: r ? [r] : [] })) }) as never;
const compra = (status: string, complete = true) => vi.fn(async () => ({ status, complete, checkedAt: AGORA.toISOString(), reason: "" })) as never;
const conferir = (r: Record<string, unknown> | null, p: PedidoDaEquipe, c = compra("nao_comprou_confirmado"), agora = AGORA) =>
  conferirRetornoDaEquipeNoEnvio(db(r), escopo, { equipe: p, promised_at: agora.toISOString() }, agora, c, AGENTE);

const marca = (m: Partial<MarcaDoRetorno> = {}): MarcaDoRetorno => ({
  retorno_id: ID(70),
  enviado_em: new Date(+AGORA - 2 * H).toISOString(),
  pedido_por_nome: "Maria",
  o_que_perguntar: "planos",
  transferir_para_user_id: ID(9),
  transferir_para_nome: "Priscila Lopes",
  ...m,
});
const t = (min: number) => new Date(+AGORA - 2 * H + min * 60_000).toISOString();
const saiu = (body: string, min: number, enviada = true): MensagemDoRetorno => ({ direction: "outbound", body, sent_at: t(min), enviada });
const lead = (body: string, min: number): MensagemDoRetorno => ({ direction: "inbound", body, sent_at: t(min), enviada: true });
const PERGUNTA = perguntaDaPassagem("Priscila Lopes");
const respondeu = (...textos: string[]) =>
  decisaoDaResposta(marca(), [saiu("Oi! Conseguiu ver os planos?", 0), lead("vi sim", 5), saiu(`Que bom. ${PERGUNTA}`, 6), ...textos.map((x, i) => lead(x, 7 + i))]);

describe("retorno pedido pela equipe — regras puras", () => {
  it("janela de 24 h decide o modo, com margem; sem mensagem do lead, só modelo", () => {
    const ultima = new Date(+AGORA - 2 * H).toISOString();
    expect(modoPelaJanela(ultima, new Date(+AGORA + 20 * H))).toBe("agente");
    expect(modoPelaJanela(ultima, new Date(+AGORA + 21 * H + 45 * 60_000))).toBe("modelo");
    expect(modoPelaJanela(null, AGORA)).toBe("modelo");
  });

  it("nome resolve só para uma pessoa; ambíguo ou ausente recusa com a lista", () => {
    const m = [
      { user_id: "a", nome: "Priscila Lopes" },
      { user_id: "b", nome: "Maria Luísa L. de Cerqueira" },
      { user_id: "c", nome: "Maria Souza" },
      { user_id: "d", nome: null },
    ];
    expect(resolverPessoa("priscila", m)).toMatchObject({ ok: true, pessoa: { user_id: "a" } });
    expect(resolverPessoa("Maria Luisa", m)).toMatchObject({ ok: true, pessoa: { user_id: "b" } });
    expect(resolverPessoa("Maria", m)).toMatchObject({ ok: false });
    expect(resolverPessoa("Pri", m)).toMatchObject({ ok: false });
    expect(resolverPessoa("Leonardo", m)).toEqual({ ok: false, candidatos: ["Priscila Lopes", "Maria Luísa L. de Cerqueira", "Maria Souza"] });
  });

  it("passagem: só o sim à pergunta fixa, enviada de fato; o resto não passa", () => {
    expect(respondeu("Sim, pode me passar para a Priscila")).toBe("aceite");
    expect(respondeu("pode sim")).toBe("aceite");
    expect(respondeu("Não quero falar com ela")).toBe("recusa");
    expect(respondeu("não, obrigado")).toBe("recusa");
    expect(respondeu("Quanto custa?")).toBe("duvida");
    expect(respondeu("Pode ser sem a Priscila")).toBe("duvida");
    expect(respondeu("sim, mas antes quero saber o preço")).toBe("duvida");
    expect(respondeu("talvez depois")).toBe("duvida");
    // "Sim" a outra pergunta que cita a pessoa não é aceite.
    expect(decisaoDaResposta(marca(), [saiu("A Priscila já te enviou o cronograma?", 0), lead("Sim", 1)])).toBe("sem_oferta");
    // A pergunta fixa com outra saída na mesma mensagem não é escolha única: o "sim" curto não decide.
    for (const oferta of [`${PERGUNTA} Ou prefere continuar comigo?`, `${PERGUNTA} Ou prefere continuar comigo`, `Prefere continuar comigo? ${PERGUNTA}`])
      expect(decisaoDaResposta(marca(), [saiu(oferta, 0), lead("Sim", 1)]), oferta).toBe("sem_oferta");
    expect(decisaoDaResposta(marca(), [saiu(`Entendi. ${PERGUNTA} 😊`, 0), lead("Sim", 1)])).toBe("aceite");
    // A pergunta certa que não saiu (sem recibo do WhatsApp) não vale.
    expect(decisaoDaResposta(marca(), [saiu(PERGUNTA, 0, false), lead("sim", 1)])).toBe("sem_oferta");
    // Resposta anterior ao retorno não conta; sem resposta pendente, nada a decidir.
    expect(decisaoDaResposta(marca(), [lead("sim", -10), saiu(PERGUNTA, 0)])).toBe("sem_oferta");
    // Sem pessoa combinada, nunca há passagem.
    expect(decisaoDaResposta(marca({ transferir_para_user_id: null, transferir_para_nome: null }), [saiu(PERGUNTA, 0), lead("sim", 1)])).toBe("sem_oferta");
    expect(classificarResposta(["   "], "Priscila")).toBe("duvida");
    // Entrada sem texto (áudio sem transcrição, imagem) pode ser a retratação: dúvida, mesmo depois de um sim.
    expect(decisaoDaResposta(marca(), [saiu(PERGUNTA, 0), lead("Sim", 1), lead("", 2)])).toBe("duvida");
    expect(decisaoDaResposta(marca(), [saiu(PERGUNTA, 0), lead("", 1)])).toBe("duvida");
    // Refeita a pergunta, o sim novo vale.
    expect(decisaoDaResposta(marca(), [saiu(PERGUNTA, 0), lead("", 1), saiu(PERGUNTA, 2), lead("sim", 3)])).toBe("aceite");
  });

  it("pedido igual só com tudo igual: conversa, destino, modelo e texto", () => {
    expect(mesmoPedido(pedido(), pedido({ pedido_id: ID(71), agendado_em: AGORA.toISOString(), substitui_pedido_id: ID(72) }))).toBe(true);
    expect(mesmoPedido(pedido(), pedido({ transferir_para_user_id: ID(10) }))).toBe(false);
    expect(mesmoPedido(pedido(), pedido({ conversation_id: ID(4) }))).toBe(false);
    const modelo = { nome: "m", idioma: "pt_BR", valores: {}, contrato: "h", channel_session_id: ID(6), conteudo: "{}", destino: "55" };
    expect(mesmoPedido(pedido({ modo: "modelo", modelo }), pedido({ modo: "modelo", modelo: { ...modelo, conteudo: '{"corpo":"outro"}' } }))).toBe(false);
  });

  it("a marca vale 72 h e nunca no futuro", () => {
    const m = { retorno_id: "r", pedido_por_nome: null, o_que_perguntar: "x", transferir_para_user_id: null, transferir_para_nome: null };
    expect(marcaValida({ ...m, enviado_em: new Date(+AGORA - 71 * H).toISOString() }, AGORA)).not.toBeNull();
    expect(marcaValida({ ...m, enviado_em: new Date(+AGORA - 73 * H).toISOString() }, AGORA)).toBeNull();
    expect(marcaValida({ ...m, enviado_em: new Date(+AGORA + H).toISOString() }, AGORA)).toBeNull();
    expect(marcaValida({ ...m, enviado_em: AGORA.toISOString(), extra: 1 }, AGORA)).toBeNull();
  });

  it("o bloco: sem pessoa não fala de passagem; com pessoa traz a pergunta exata; no aceite, o aviso exato", () => {
    const sem = blocoDoRetornoDaEquipe(marca({ transferir_para_user_id: null, transferir_para_nome: null }));
    expect(sem).not.toContain("passe a conversa");
    expect(blocoDoRetornoDaEquipe(marca())).toContain(PERGUNTA);
    expect(blocoDoRetornoDaEquipe(marca(), "duvida")).toContain(PERGUNTA);
    expect(blocoDoRetornoDaEquipe(marca(), "aceite")).toContain(avisoDaPassagem("Priscila Lopes"));
    expect(blocoDoRetornoDaEquipe(marca(), "recusa")).not.toContain(PERGUNTA);
  });

  it("não enviado pela conferência aparece como não disparado, nunca como concluído", () => {
    expect(situacaoDoRetorno({ enabled: false, cancelled_at: null, last_error: "nao_enviado:comprou" })).toBe("nao_disparado");
    expect(situacaoDoRetorno({ enabled: false, cancelled_at: null, last_error: null })).toBe("disparado");
  });

  it("pedido da equipe enfileirado (o agendador desliga a linha antes do envio): sem desfecho, nunca 'concluída'", () => {
    const daEquipe = { source: "equipe", equipe: pedido() };
    const linhaDaFila = (last_error: string | null, payload: unknown = daEquipe) => ({ enabled: false, cancelled_at: null, last_error, payload });
    expect(situacaoDoRetorno(linhaDaFila(null))).toBe("sem_desfecho");
    expect(statusDaPromessaNaFila(linhaDaFila(null))).toBe("sem confirmação");
    expect(statusDaPromessaNaFila(linhaDaFila("enviado:2026-11-18T13:00:07.000Z"))).toBe("concluída");
    expect(statusDaPromessaNaFila(linhaDaFila("nao_enviado:comprou"))).toBe("não disparada");
    // Retorno legado (da Marina): continua como era.
    expect(statusDaPromessaNaFila(linhaDaFila(null, { reason: "x", promise: "y" }))).toBe("concluída");
    expect(statusDaPromessaNaFila(linhaDaFila(null, null))).toBe("concluída");
  });
});

describe("retorno pedido pela equipe — conferência no envio", () => {
  it("tudo certo: envia", async () => {
    expect(await conferir(linha(), pedido())).toMatchObject({ tipo: "enviar" });
  });

  it.each([
    ["fora do horário (22h)", linha(), new Date("2026-11-19T01:00:00Z"), "fora_do_horario"],
    ["atendente atribuída", linha({ assigned_to_user_id: "u", assignee_kind: "user" }), AGORA, "pessoa_no_comando"],
    ["silenciada", linha({ silenciada: true }), AGORA, "pessoa_no_comando"],
    ["sempre humano", linha({ force_human: true }), AGORA, "pessoa_no_comando"],
    ["conversa fechada", linha({ status: "closed" }), AGORA, "pessoa_no_comando"],
    ["bloqueado", linha({ is_blocked: true }), AGORA, "contato_restrito"],
    ["pediu para parar", linha({ ai_opt_out: true }), AGORA, "contato_restrito"],
    ["marcado como pessoal depois da prévia", linha({ is_personal: true }), AGORA, "contato_restrito"],
    ["(c01.39) etiqueta não chamar depois de agendar", linha({ nao_contatar: true }), AGORA, "nao_contatar"],
    ["lead respondeu depois do pedido", linha({ last_inbound_at: new Date(+AGORA - H).toISOString() }), AGORA, "lead_respondeu_antes"],
    ["janela de 24 h fechou, sem modelo", linha({ last_inbound_at: new Date(+AGORA - 25 * H).toISOString() }), AGORA, "janela_fechada_sem_modelo"],
    ["negócio ganho", linha({ lead_status: "won" }), AGORA, "comprou"],
    ["sem conversa", null, AGORA, "conversa_indisponivel"],
    ["Marina pausada (o agente fixado)", linha({ agente_ativo: false }), AGORA, "marina_pausada"],
    ["pedido cancelado pela pessoa", linha({ pedido_cancelado: true }), AGORA, "cancelado"],
    ["pedido trocado por outro", linha({ pedido_cancelado: null }), AGORA, "pedido_substituido"],
    ["outra Marina que não a autorizada na prévia", linha(), AGORA, "agente_mudou", ID(51)],
  ])("não envia: %s", async (_n, r, agora, motivo, autorizada?: string) => {
    const p = pedido(autorizada ? { agente_id: autorizada } : {});
    expect(await conferir(r, p, compra("nao_comprou_confirmado"), agora as Date)).toEqual({ tipo: "nao_enviar", motivo });
  });

  it("modelo: canal ou destino diferente do confirmado não envia; o mesmo segue para a compra", async () => {
    const modelo = { nome: "m", idioma: "pt_BR", valores: {}, contrato: "h", channel_session_id: "33333333-3333-4333-8333-333333333333", conteudo: "{}", destino: "5511999990000" };
    const fechada = { last_inbound_at: new Date(+AGORA - 30 * H).toISOString() };
    const p = pedido({ modo: "modelo", modelo, agendado_em: new Date(+AGORA - 25 * H).toISOString() });
    expect(await conferir(linha(fechada), p)).toEqual({ tipo: "nao_enviar", motivo: "modelo_ou_canal_mudou" });
    const mesmoCanal = { ...fechada, channel_session_id: modelo.channel_session_id };
    expect(await conferir(linha({ ...mesmoCanal, phone_number: "5511888880000" }), p)).toEqual({ tipo: "nao_enviar", motivo: "modelo_ou_canal_mudou" });
    expect(await conferir(linha(mesmoCanal), p)).toMatchObject({ tipo: "enviar" });
  });

  it("(c01.39) a leitura do estado traz a etiqueta não chamar do contato e dos negócios", async () => {
    const d: any = db(linha());
    await conferirRetornoDaEquipeNoEnvio(d, escopo, { equipe: pedido(), promised_at: AGORA.toISOString() }, AGORA, compra("nao_comprou_confirmado"), AGENTE);
    expect(d.query.mock.calls[0][0]).toMatch(/'nao-contatar' = any\(c\.tags\) or exists \(select 1 from crm_leads nc_l/);
  });

  it("outra conversa que não a do pedido não envia", async () => {
    expect(await conferir(linha(), pedido({ conversation_id: ID(4) }))).toEqual({ tipo: "nao_enviar", motivo: "conversa_diferente" });
  });

  it("confere o agente fixado e o próprio pedido no banco", async () => {
    const d = db(linha());
    await conferirRetornoDaEquipeNoEnvio(d, escopo, { equipe: pedido(), promised_at: AGORA.toISOString() }, AGORA, compra("nao_comprou_confirmado"), AGENTE);
    const params = (d as unknown as { query: ReturnType<typeof vi.fn> }).query.mock.calls[0]![1] as unknown[];
    expect(params[4]).toBe(AGENTE);
    expect(params[5]).toBe(ID(70));
  });

  it("compra: confirmada não envia; em revisão não envia; sem resposta espera até 1 h e depois desiste", async () => {
    expect(await conferir(linha(), pedido(), compra("confirmado"))).toEqual({ tipo: "nao_enviar", motivo: "comprou" });
    expect(await conferir(linha(), pedido(), compra("revisao"))).toEqual({ tipo: "nao_enviar", motivo: "compra_em_revisao" });
    expect(await conferir(linha(), pedido(), compra("nao_comprou_confirmado", false))).toMatchObject({ tipo: "adiar" });
    const tarde = conferirRetornoDaEquipeNoEnvio(db(linha()), escopo, { equipe: pedido(), promised_at: new Date(+AGORA - 2 * H).toISOString() }, AGORA, compra("indisponivel"), AGENTE);
    expect(await tarde).toEqual({ tipo: "nao_enviar", motivo: "compra_nao_confirmada" });
  });

  it("produto da oferta vai para a consulta de compra; sem produto, consulta sem oferta", async () => {
    const c = compra("nao_comprou_confirmado") as unknown as ReturnType<typeof vi.fn>;
    await conferir(linha(), pedido(), c as never);
    expect(c).toHaveBeenCalledWith({ leadId: "lead", productKey: "petrobras", now: AGORA });
    await conferir(linha({ produto_chave: null }), pedido(), c as never);
    expect(c).toHaveBeenLastCalledWith({ leadId: "lead", productKey: null, now: AGORA });
  });

  it("pedido inválido não envia", async () => {
    expect(await conferir(linha(), { ...pedido(), modo: "outro" } as never)).toEqual({ tipo: "nao_enviar", motivo: "pedido_invalido" });
  });
});

describe("retorno pedido pela equipe — a passagem só acontece com o recibo do aviso e a mesma marca", () => {
  // A conversa relida dentro da transação: pergunta, "sim" e o aviso deste turno (depois de `desde`, não conta).
  const conversaAceita = [saiu(PERGUNTA, 0), lead("sim", 1), saiu(avisoDaPassagem("Priscila Lopes"), 125)];
  function cliente(o: { avisos?: string[]; revalida?: number; mensagens?: MensagemDoRetorno[] }) {
    const sqls: string[] = [];
    const query = vi.fn(async (sql: string) => {
      sqls.push(sql.replace(/\s+/g, " ").trim());
      if (sql.includes("c01:retorno-equipe:aviso")) return { rows: (o.avisos ?? []).map((body) => ({ body })), rowCount: o.avisos?.length ?? 0 };
      if (sql.includes("c01:retorno-equipe:revalidar")) return { rows: [], rowCount: o.revalida ?? 1 };
      if (sql.includes("c01:retorno-equipe:respostas")) return { rows: o.mensagens ?? conversaAceita };
      return { rows: [], rowCount: 1 };
    });
    const release = vi.fn();
    return { pool: { connect: async () => ({ query, release }) }, sqls, release };
  }
  const concluir = (c: ReturnType<typeof cliente>) =>
    concluirPassagemCombinada(c.pool as never, escopo, marca(), "job", AGORA.toISOString());

  it("aviso entregue e tudo valendo: atribui à pessoa e consome a marca, numa transação", async () => {
    const c = cliente({ avisos: [`Que ótimo! ${avisoDaPassagem("Priscila Lopes")}`] });
    expect(await concluir(c)).toBe("atribuida");
    const ordem = ["begin", "revalidar", "respostas", "fn_conversation_assign", "tirar-marca", "commit"].map((x) => c.sqls.findIndex((q) => q.includes(x)));
    expect(ordem.every((i, k) => i >= 0 && (k === 0 || i > ordem[k - 1]!))).toBe(true);
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it("o aviso não saiu (ou saiu outro texto): ninguém recebe a conversa", async () => {
    for (const avisos of [[], ["Vou ver com a equipe e te retorno."]]) {
      const c = cliente({ avisos });
      expect(await concluir(c)).toBe("sem_aviso");
      expect(c.sqls.some((q) => q.includes("fn_conversation_assign"))).toBe(false);
    }
  });

  it("retratação chegada depois da primeira decisão: relida sob a trava, desfaz e não atribui", async () => {
    for (const depois of ["não, espera", "Quanto custa?", ""]) {
      const c = cliente({ avisos: [avisoDaPassagem("Priscila Lopes")], mensagens: [...conversaAceita, lead(depois, 126)] });
      expect(await concluir(c), depois).toBe("mudou");
      expect(c.sqls.some((q) => q.includes("fn_conversation_assign"))).toBe(false);
      expect(c.sqls.at(-1)).toBe("rollback");
    }
    // Um "obrigado" depois do aviso não desfaz o aceite.
    expect(await concluir(cliente({ avisos: [avisoDaPassagem("Priscila Lopes")], mensagens: [...conversaAceita, lead("obrigado", 126)] }))).toBe("atribuida");
  });

  it("cancelado ou mudado no meio (a marca sumiu, alguém assumiu): desfaz e não atribui", async () => {
    const c = cliente({ avisos: [avisoDaPassagem("Priscila Lopes")], revalida: 0 });
    expect(await concluir(c)).toBe("mudou");
    expect(c.sqls.some((q) => q.includes("fn_conversation_assign"))).toBe(false);
    expect(c.sqls.at(-1)).toBe("rollback");
  });
});
