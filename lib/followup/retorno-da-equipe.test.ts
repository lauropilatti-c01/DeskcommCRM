import { describe, expect, it, vi } from "vitest";

import {
  conferirRetornoDaEquipeNoEnvio,
  fraseDoLeadConfere,
  marcaValida,
  modoPelaJanela,
  resolverPessoa,
  blocoDoRetornoDaEquipe,
  type PedidoDaEquipe,
} from "./retorno-da-equipe";
import { situacaoDoRetorno } from "./retorno";

const H = 3_600_000;
// 18/11/2026 10:00 em Brasília (13:00 UTC).
const AGORA = new Date("2026-11-18T13:00:00Z");
const pedido = (p: Partial<PedidoDaEquipe> = {}): PedidoDaEquipe => ({
  pedido_por_nome: "Maria",
  o_que_perguntar: "se olhou os planos com a família",
  transferir_para_user_id: "11111111-1111-4111-8111-111111111111",
  transferir_para_nome: "Priscila Lopes",
  modo: "agente",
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
  is_blocked: false,
  ai_opt_out: false,
  force_human: false,
  is_anonymized: false,
  is_merged_into: null,
  lead_id: "lead",
  lead_status: "open",
  produto_chave: "petrobras",
  marina_ativa: true,
  ...r,
});
const escopo = { organizationId: "org", contactId: "c", conversationId: "cv", channelSessionId: "22222222-2222-4222-8222-222222222222" };
const db = (r: Record<string, unknown> | null) => ({ query: vi.fn(async () => ({ rows: r ? [r] : [] })) }) as never;
const compra = (status: string, complete = true) => vi.fn(async () => ({ status, complete, checkedAt: AGORA.toISOString(), reason: "" })) as never;
const conferir = (r: Record<string, unknown> | null, p: PedidoDaEquipe, c = compra("nao_comprou_confirmado"), agora = AGORA) =>
  conferirRetornoDaEquipeNoEnvio(db(r), escopo, { equipe: p, promised_at: agora.toISOString() }, agora, c);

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

  it("a frase de aceite precisa estar inteira numa mensagem do lead", () => {
    expect(fraseDoLeadConfere("Sim, pode passar!", ["oi", "Sim pode passar pra ela"])).toBe(true);
    expect(fraseDoLeadConfere("sim", ["simplesmente não"])).toBe(false);
    expect(fraseDoLeadConfere("quero falar com ela", ["ainda não sei"])).toBe(false);
    expect(fraseDoLeadConfere("", ["sim"])).toBe(false);
  });

  it("a marca vale 72 h e nunca no futuro", () => {
    const m = { retorno_id: "r", pedido_por_nome: null, o_que_perguntar: "x", transferir_para_user_id: null, transferir_para_nome: null };
    expect(marcaValida({ ...m, enviado_em: new Date(+AGORA - 71 * H).toISOString() }, AGORA)).not.toBeNull();
    expect(marcaValida({ ...m, enviado_em: new Date(+AGORA - 73 * H).toISOString() }, AGORA)).toBeNull();
    expect(marcaValida({ ...m, enviado_em: new Date(+AGORA + H).toISOString() }, AGORA)).toBeNull();
    expect(marcaValida({ ...m, enviado_em: AGORA.toISOString(), extra: 1 }, AGORA)).toBeNull();
  });

  it("o bloco só fala de passagem quando há pessoa combinada", () => {
    const base = { retorno_id: "r", enviado_em: AGORA.toISOString(), pedido_por_nome: "Maria", o_que_perguntar: "planos" };
    expect(blocoDoRetornoDaEquipe({ ...base, transferir_para_user_id: null, transferir_para_nome: null })).not.toContain("passar_para_pessoa_combinada");
    expect(blocoDoRetornoDaEquipe({ ...base, transferir_para_user_id: "u", transferir_para_nome: "Priscila" })).toContain("passar_para_pessoa_combinada");
  });

  it("não enviado pela conferência aparece como não disparado, nunca como concluído", () => {
    expect(situacaoDoRetorno({ enabled: false, cancelled_at: null, last_error: "nao_enviado:comprou" })).toBe("nao_disparado");
    expect(situacaoDoRetorno({ enabled: false, cancelled_at: null, last_error: null })).toBe("disparado");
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
    ["lead respondeu depois do pedido", linha({ last_inbound_at: new Date(+AGORA - H).toISOString() }), AGORA, "lead_respondeu_antes"],
    ["janela de 24 h fechou, sem modelo", linha({ last_inbound_at: new Date(+AGORA - 25 * H).toISOString() }), AGORA, "janela_fechada_sem_modelo"],
    ["negócio ganho", linha({ lead_status: "won" }), AGORA, "comprou"],
    ["sem conversa", null, AGORA, "conversa_indisponivel"],
    ["Marina pausada", linha({ marina_ativa: false }), AGORA, "marina_pausada"],
  ])("não envia: %s", async (_n, r, agora, motivo) => {
    const p = pedido();
    expect(await conferir(r, p, compra("nao_comprou_confirmado"), agora as Date)).toEqual({ tipo: "nao_enviar", motivo });
  });

  it("modelo: canal diferente do escolhido não envia; mesmo canal segue para a compra", async () => {
    const modelo = { nome: "m", idioma: "pt_BR", valores: {}, contrato: "h", channel_session_id: "33333333-3333-4333-8333-333333333333" };
    const fechada = { last_inbound_at: new Date(+AGORA - 30 * H).toISOString() };
    const p = pedido({ modo: "modelo", modelo, agendado_em: new Date(+AGORA - 25 * H).toISOString() });
    expect(await conferir(linha(fechada), p)).toEqual({ tipo: "nao_enviar", motivo: "modelo_ou_canal_mudou" });
    expect(await conferir(linha({ ...fechada, channel_session_id: modelo.channel_session_id }), p)).toMatchObject({ tipo: "enviar" });
  });

  it("compra: confirmada não envia; em revisão não envia; sem resposta espera até 1 h e depois desiste", async () => {
    expect(await conferir(linha(), pedido(), compra("confirmado"))).toEqual({ tipo: "nao_enviar", motivo: "comprou" });
    expect(await conferir(linha(), pedido(), compra("revisao"))).toEqual({ tipo: "nao_enviar", motivo: "compra_em_revisao" });
    expect(await conferir(linha(), pedido(), compra("nao_comprou_confirmado", false))).toMatchObject({ tipo: "adiar" });
    const tarde = conferirRetornoDaEquipeNoEnvio(db(linha()), escopo, { equipe: pedido(), promised_at: new Date(+AGORA - 2 * H).toISOString() }, AGORA, compra("indisponivel"));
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
