import { describe, expect, it } from "vitest";

import {
  avaliarC01CP,
  concluirComCompraC01CP,
  deveRearmarControle,
  diaSeguinteAsC01CP,
  donaLiberaC01CP,
  equipeDeveResposta,
  PARAMETROS_C01_CP,
  posicaoDoToqueC01CP,
  proximoHorarioPermitidoC01CP,
  type EtapaC01CP,
  type FatosC01CP,
  type MarcaC01CP,
} from "./c01-controle-pagamento";
import { conferirFluxoC01CP } from "./c01-controle-pagamento-runtime";

const DONA = "11111111-1111-4111-8111-111111111111";
const OUTRA = "22222222-2222-4222-8222-222222222222";
const ENR = "33333333-3333-4333-8333-333333333333";
const ENR_B = "44444444-4444-4444-8444-444444444444";
const PTR = "55555555-5555-4555-8555-555555555555";
const at = (s: string) => new Date(`2026-11-24T${s}:00-03:00`);
const amanha = (s: string) => new Date(`2026-11-25T${s}:00-03:00`);
const iso = (d: Date) => d.toISOString();

function marca(over: Partial<MarcaC01CP> = {}): MarcaC01CP {
  return { ligado_por_user_id: DONA, ligado_em: iso(at("16:50")), pointer_id: PTR, enrollment_id: ENR, ciclo_em: iso(at("16:50")), ...over };
}
function fatos(over: Partial<FatosC01CP> = {}): FatosC01CP {
  return {
    tipo: "controle",
    enrollmentId: ENR,
    marca: marca(),
    conversa: { status: "open", assignee_kind: "user", assigned_to_user_id: DONA },
    contato: { is_blocked: false, ai_opt_out: false, force_human: false, is_anonymized: false, is_personal: false, is_merged_into: null },
    // Exemplo da Pri: cliente às 16h, equipe responde às 16h50 (o ciclo nasce na resposta).
    inicio: iso(at("16:50")),
    ultimaDoCliente: iso(at("16:00")),
    ultimaDaEquipe: iso(at("16:50")),
    passo: "text",
    toques: [],
    // Por padrão o passo atual é o do próximo toque; o teste do toque pulado muda isto.
    posicao: (over.toques?.length ?? 0) + 1,
    ...over,
  };
}
const naoComprou = { status: "nao_comprou_confirmado" as const, complete: true };
const ate = (e: EtapaC01CP) => (e.kind === "defer" ? new Date(e.until).toISOString() : null);
function decidir(f: FatosC01CP, now: Date, compra: Parameters<typeof concluirComCompraC01CP>[1] = naoComprou) {
  const e = avaliarC01CP(f, now);
  return e.kind === "conferir_compra" ? concluirComCompraC01CP(e, compra, now) : e;
}

describe("Controle: horários", () => {
  it("cliente às 16h, equipe às 16h50: primeira cobrança no mínimo às 17h30", () => {
    expect(ate(avaliarC01CP(fatos(), at("17:29")))).toBe(iso(at("17:30")));
    expect(decidir(fatos(), at("17:30"))).toEqual({ kind: "send", touch: 1, transport: "text" });
  });

  it("nova bolha da vendedora depois de ligar empurra o toque: 40 min depois da última resposta dela", () => {
    const f = fatos({ ultimaDaEquipe: iso(at("17:10")) });
    expect(ate(avaliarC01CP(f, at("17:30")))).toBe(iso(at("17:50")));
  });

  it("segundo toque no dia seguinte, a partir das 10h de Brasília", () => {
    const f = fatos({ toques: [{ enviadoEm: iso(at("17:30")), confirmado: true, falhou: false }] });
    expect(ate(avaliarC01CP(f, at("23:00")))).toBe(iso(amanha("10:00")));
    expect(ate(avaliarC01CP(f, amanha("09:59")))).toBe(iso(amanha("10:00")));
    // Às 10h do dia seguinte, 18 h depois do cliente: janela aberta, texto sai.
    expect(decidir(f, amanha("10:00"))).toEqual({ kind: "send", touch: 2, transport: "text" });
  });

  it("toque que vence depois das 21h espera as 8h; o segundo vai para o dia seguinte a esse", () => {
    const f = fatos({ inicio: iso(at("20:40")), ultimaDoCliente: iso(at("20:30")), ultimaDaEquipe: iso(at("20:40")) });
    expect(avaliarC01CP(f, at("20:50"))).toMatchObject({ kind: "defer", until: iso(amanha("08:00")) });
    const depois = fatos({ ...f, posicao: 2, toques: [{ enviadoEm: iso(amanha("08:00")), confirmado: true, falhou: false }] });
    expect(ate(avaliarC01CP(depois, amanha("09:00")))).toBe(new Date("2026-11-26T10:00:00-03:00").toISOString());
  });

  it("dois toques e acabou: o nó final conclui, sem ciclo sem fim", () => {
    const dois = [
      { enviadoEm: iso(at("17:30")), confirmado: true, falhou: false },
      { enviadoEm: iso(amanha("10:00")), confirmado: true, falhou: false },
    ];
    expect(avaliarC01CP(fatos({ toques: dois }), amanha("11:00"))).toEqual({ kind: "complete", reason: "controle_concluido" });
    expect(avaliarC01CP(fatos({ passo: "fim" }), amanha("11:00"))).toEqual({ kind: "complete", reason: "controle_concluido" });
  });
});

describe("resposta, dívida da equipe e janela", () => {
  it("cliente escreveu depois do início do ciclo: cancela o pendente", () => {
    expect(avaliarC01CP(fatos({ ultimaDoCliente: iso(at("17:05")) }), at("17:30"))).toEqual({ kind: "cancel", reason: "respondeu" });
  });

  it("nunca envia quando a equipe deve resposta", () => {
    const f = fatos({ inicio: iso(at("17:00")), ultimaDoCliente: iso(at("16:00")), ultimaDaEquipe: iso(at("15:00")) });
    expect(decidir(f, at("17:40"))).toEqual({ kind: "cancel", reason: "equipe_deve_resposta" });
    expect(equipeDeveResposta(iso(at("16:00")), null)).toBe(true);
    expect(equipeDeveResposta(iso(at("16:00")), iso(at("16:50")))).toBe(false);
    expect(equipeDeveResposta(null, null)).toBe(false);
  });

  it("fora das 24 h: texto não sai; modelo aprovado sai", () => {
    const base = {
      inicio: iso(at("09:10")),
      ultimaDoCliente: iso(at("09:00")),
      ultimaDaEquipe: iso(at("09:10")),
      toques: [{ enviadoEm: iso(at("09:50")), confirmado: true, falhou: false }],
    };
    expect(decidir(fatos(base), amanha("10:00"))).toEqual({ kind: "cancel", reason: "janela_fechada_sem_modelo" });
    expect(decidir(fatos({ ...base, passo: "template" }), amanha("10:00"))).toEqual({ kind: "send", touch: 2, transport: "template" });
  });

  it("passo que não é texto fixo nem modelo (IA, etapa) não sai", () => {
    expect(avaliarC01CP(fatos({ passo: "outro" }), at("17:30"))).toEqual({ kind: "cancel", reason: "passo_nao_suportado" });
  });

  it("toque anterior sem recibo ou com falha interrompe a sequência", () => {
    const sem = fatos({ toques: [{ enviadoEm: iso(at("17:30")), confirmado: false, falhou: false }] });
    expect(avaliarC01CP(sem, amanha("10:00"))).toEqual({ kind: "cancel", reason: "toque_anterior_sem_confirmacao" });
    const falhou = fatos({ toques: [{ enviadoEm: iso(at("17:30")), confirmado: false, falhou: true }] });
    expect(avaliarC01CP(falhou, amanha("10:00"))).toEqual({ kind: "cancel", reason: "toque_anterior_falhou" });
  });
});

describe("dona da conversa e isolamento", () => {
  it("assumida por outra pessoa ou devolvida: não envia", () => {
    expect(decidir(fatos({ conversa: { status: "open", assignee_kind: "user", assigned_to_user_id: OUTRA } }), at("17:30")))
      .toEqual({ kind: "cancel", reason: "conversa_com_outra_pessoa" });
    expect(decidir(fatos({ conversa: { status: "open", assignee_kind: "ai", assigned_to_user_id: null } }), at("17:30")))
      .toEqual({ kind: "cancel", reason: "conversa_com_outra_pessoa" });
  });

  it("desligado (sem marca) ou marca de outra inscrição: não envia", () => {
    expect(decidir(fatos({ marca: null }), at("17:30"))).toEqual({ kind: "cancel", reason: "desligado" });
    expect(decidir(fatos({ marca: marca({ enrollment_id: ENR_B }) }), at("17:30"))).toEqual({ kind: "cancel", reason: "desligado" });
  });

  it("nada é decidido antes do horário, nem a falta da marca (gravada logo depois da inscrição)", () => {
    expect(avaliarC01CP(fatos({ marca: null }), at("17:00")).kind).toBe("defer");
  });

  it("liberação estreita: só a inscrição da dona atual, só Controle/Pagamento, nunca com trava de passagem", () => {
    const row = {
      tipo: "controle", marca: marca(), assignee_kind: "user", assigned_to_user_id: DONA,
      is_blocked: false, ai_opt_out: false, force_human: false, is_anonymized: false, is_personal: false, is_merged_into: null,
    };
    expect(donaLiberaC01CP(row, ENR)).toBe(true);
    expect(donaLiberaC01CP({ ...row, assigned_to_user_id: OUTRA }, ENR)).toBe(false);
    expect(donaLiberaC01CP({ ...row, force_human: true }, ENR)).toBe(false);
    expect(donaLiberaC01CP({ ...row, ai_opt_out: true }, ENR)).toBe(false);
    expect(donaLiberaC01CP({ ...row, tipo: "oferta" }, ENR)).toBe(false);
    // Outra conversa (outra inscrição) não aproveita a marca desta.
    expect(donaLiberaC01CP(row, ENR_B)).toBe(false);
  });

  it("(c01.39) etiqueta não chamar: o toque vencido cancela com o motivo e a dona não libera", () => {
    const contato = { ...fatos().contato, nao_contatar: true };
    expect(decidir(fatos({ contato }), at("17:30"))).toEqual({ kind: "cancel", reason: "nao_contatar" });
    const row = { tipo: "controle", marca: marca(), assignee_kind: "user", assigned_to_user_id: DONA, ...contato };
    expect(donaLiberaC01CP(row, ENR)).toBe(false);
  });
});

describe("compra antes de cada envio", () => {
  const f = fatos({ tipo: "pagamento", inicio: iso(at("14:00")), ultimaDoCliente: iso(at("13:55")), ultimaDaEquipe: iso(at("14:00")) });
  it("comprou, ganho, em revisão ou sem negócio: não envia", () => {
    expect(decidir(f, at("14:20"), { status: "confirmado", complete: true })).toEqual({ kind: "cancel", reason: "comprou" });
    expect(decidir(f, at("14:20"), "ganho")).toEqual({ kind: "cancel", reason: "comprou" });
    expect(decidir(f, at("14:20"), { status: "revisao", complete: true })).toEqual({ kind: "cancel", reason: "compra_em_revisao" });
    expect(decidir(f, at("14:20"), "sem_negocio")).toEqual({ kind: "cancel", reason: "compra_sem_dado" });
  });

  it("dado indisponível: reconsulta por até 1 h e depois desiste, sem enviar", () => {
    expect(decidir(f, at("14:20"), { status: "indisponivel", complete: false })).toEqual({
      kind: "defer", reason: "compra_em_coleta", until: iso(at("14:25")),
    });
    expect(decidir(f, at("14:20"), { status: "nao_comprou_confirmado", complete: false }).kind).toBe("defer");
    expect(decidir(f, at("15:17"), { status: "indisponivel", complete: false })).toEqual({ kind: "cancel", reason: "compra_nao_confirmada" });
  });

  it("não comprou confirmado: envia", () => {
    expect(decidir(f, at("14:20"))).toEqual({ kind: "send", touch: 1, transport: "text" });
  });
});

describe("Pagamento: esperas do parâmetro", () => {
  const [e1, e2, e3, e4] = PARAMETROS_C01_CP.pagamento.esperasMin;
  it("sequência da Pri: 20 min, 2 h, 30 min, 2 h", () => {
    expect(PARAMETROS_C01_CP.pagamento.esperasMin).toEqual([20, 120, 30, 120]);
  });
  const f = fatos({ tipo: "pagamento", inicio: iso(at("14:00")), ultimaDoCliente: iso(at("13:55")), ultimaDaEquipe: iso(at("14:00")) });
  it("primeiro toque depois de ligar; o seguinte, depois do anterior; depois conclui", () => {
    expect(ate(avaliarC01CP(f, at("14:00")))).toBe(new Date(+at("14:00") + e1! * 60_000).toISOString());
    const um = fatos({ ...f, posicao: 2, toques: [{ enviadoEm: iso(at("14:20")), confirmado: true, falhou: false }] });
    expect(ate(avaliarC01CP(um, at("14:30")))).toBe(new Date(+at("14:20") + e2! * 60_000).toISOString());
    const dois = fatos({ ...um, posicao: 3, toques: [...um.toques, { enviadoEm: iso(at("16:20")), confirmado: true, falhou: false }] });
    expect(ate(avaliarC01CP(dois, at("16:30")))).toBe(new Date(+at("16:20") + e3! * 60_000).toISOString());
    const tres = fatos({ ...dois, posicao: 4, toques: [...dois.toques, { enviadoEm: iso(at("16:50")), confirmado: true, falhou: false }] });
    expect(ate(avaliarC01CP(tres, at("17:00")))).toBe(new Date(+at("16:50") + e4! * 60_000).toISOString());
    const todos = fatos({ ...tres, posicao: 5, toques: [...tres.toques, { enviadoEm: iso(at("18:50")), confirmado: true, falhou: false }] });
    expect(avaliarC01CP(todos, at("19:00"))).toEqual({ kind: "complete", reason: "pagamento_concluido" });
  });
  it("fluxo publicado com 2 mensagens: depois do 2º toque o nó final conclui, sem esperar o 3º", () => {
    const dois = fatos({ ...f, passo: "fim", posicao: null, toques: [
      { enviadoEm: iso(at("14:20")), confirmado: true, falhou: false },
      { enviadoEm: iso(at("16:20")), confirmado: true, falhou: false },
    ] });
    expect(avaliarC01CP(dois, at("16:30"))).toEqual({ kind: "complete", reason: "pagamento_concluido" });
  });
});

describe("rearme do Controle", () => {
  const conversa = { assignee_kind: "user", assigned_to_user_id: DONA, last_inbound_at: iso(at("18:00")) };
  it("rearma depois da resposta da vendedora a uma mensagem nova do cliente", () => {
    expect(deveRearmarControle(marca(), conversa, DONA)).toBe(true);
    // Ligado esperando a resposta da equipe (sem ciclo ainda).
    expect(deveRearmarControle(marca({ enrollment_id: null, ciclo_em: null }), conversa, DONA)).toBe(true);
  });
  it("nada de par novo a cada bolha: sem mensagem do cliente depois do ciclo, não rearma", () => {
    expect(deveRearmarControle(marca(), { ...conversa, last_inbound_at: iso(at("16:00")) }, DONA)).toBe(false);
  });
  it("só a pessoa que ligou, com a conversa assumida por ela", () => {
    expect(deveRearmarControle(marca(), conversa, OUTRA)).toBe(false);
    expect(deveRearmarControle(marca(), { ...conversa, assigned_to_user_id: OUTRA }, OUTRA)).toBe(false);
    expect(deveRearmarControle(null, conversa, DONA)).toBe(false);
  });
});

describe("horário de Brasília", () => {
  it("faixa 8h–21h e dia seguinte", () => {
    expect(new Date(proximoHorarioPermitidoC01CP(+at("07:00"))).toISOString()).toBe(iso(at("08:00")));
    expect(new Date(proximoHorarioPermitidoC01CP(+at("21:00"))).toISOString()).toBe(iso(amanha("08:00")));
    expect(proximoHorarioPermitidoC01CP(+at("12:00"))).toBe(+at("12:00"));
    // 23h30 de Brasília já é o dia 25 em UTC: o "dia seguinte" continua sendo o de Brasília.
    expect(new Date(diaSeguinteAsC01CP(+at("23:30"), 10)).toISOString()).toBe(iso(amanha("10:00")));
  });
});

describe("fluxo configurado", () => {
  const graph = (over: Record<string, unknown> = {}) => ({
    settings: { c01_acompanhamento: { version: 1, kind: "controle", activated_at: "2026-11-24T12:00:00Z" } },
    nodes: [
      { id: "t", type: "trigger" },
      { id: "a1", type: "action", config: { mode: "text" } },
      { id: "a2", type: "action", config: { mode: "template" } },
      { id: "f", type: "end" },
    ],
    ...over,
  });
  const linha = (over: Record<string, unknown> = {}) => ({ id: PTR, name: "Controle", trigger_config: { kind: "manual", cancel_on_reply: true }, graph: graph(), ...over });
  it("aceita o fluxo manual, com cancelamento na resposta, aprovado e com 2 mensagens", () => {
    expect(conferirFluxoC01CP("controle", [linha()])).toEqual({ ok: true, pointerId: PTR, nome: "Controle" });
  });
  it("sem fluxo, mais de um, sem aprovação, gatilho errado, passo de IA ou quantidade errada: desabilita com motivo", () => {
    expect(conferirFluxoC01CP("controle", [])).toMatchObject({ ok: false });
    expect(conferirFluxoC01CP("controle", [linha(), linha()])).toMatchObject({ ok: false });
    expect(conferirFluxoC01CP("controle", [linha({ graph: graph({ settings: { c01_acompanhamento: { activated_at: null } } }) })])).toMatchObject({ ok: false });
    expect(conferirFluxoC01CP("controle", [linha({ trigger_config: { kind: "manual" } })])).toMatchObject({ ok: false });
    expect(conferirFluxoC01CP("controle", [linha({ graph: graph({ nodes: [{ type: "trigger" }, { type: "action", config: { mode: "ai_message" } }, { type: "action", config: { mode: "text" } }] }) })])).toMatchObject({ ok: false });
    expect(conferirFluxoC01CP("controle", [linha({ graph: graph({ nodes: [{ type: "trigger" }, { type: "action", config: { mode: "text" } }] }) })])).toMatchObject({ ok: false });
  });
  it("Pagamento aceita de 1 a 4 mensagens (o fluxo de 2 no ar continua valendo); 0 ou 5 desabilita", () => {
    const acoes = (n: number) => [{ type: "trigger" }, ...Array.from({ length: n }, () => ({ type: "action", config: { mode: "text" } })), { type: "end" }];
    const pag = (n: number) => linha({ name: "Pagamento", graph: graph({ nodes: acoes(n) }) });
    for (const n of [1, 2, 4]) expect(conferirFluxoC01CP("pagamento", [pag(n)])).toMatchObject({ ok: true });
    for (const n of [0, 5]) expect(conferirFluxoC01CP("pagamento", [pag(n)])).toEqual({ ok: false, motivo: "O fluxo de Pagamento precisa ter de 1 a 4 mensagens." });
  });
});

describe("número do toque pela posição no fluxo (revisão N3)", () => {
  const nodes = [{ id: "t", type: "trigger" }, { id: "a1", type: "action" }, { id: "a2", type: "action" }, { id: "f", type: "end" }];
  const edges = [{ source: "t", target: "a1" }, { source: "a1", target: "a2" }, { source: "a2", target: "f" }];
  it("posição segue as arestas a partir do gatilho, não a ordem da lista", () => {
    expect(posicaoDoToqueC01CP(nodes, edges, "a1")).toBe(1);
    expect(posicaoDoToqueC01CP([...nodes].reverse(), edges, "a2")).toBe(2);
    expect(posicaoDoToqueC01CP(nodes, edges, "f")).toBeNull();
    // Bifurcação ou ciclo: sem posição confiável.
    expect(posicaoDoToqueC01CP(nodes, [...edges, { source: "a1", target: "f" }], "a2")).toBeNull();
    expect(posicaoDoToqueC01CP(nodes, [{ source: "t", target: "a1" }, { source: "a1", target: "t" }], "a2")).toBeNull();
  });
  it("toque 1 pulado sem registro: o 2º passo não sai como se fosse o 1º", () => {
    // No 2º passo, sem tentativa registrada do 1º, às 17h30 (40 min): antes saía o "dia seguinte" agora.
    expect(decidir(fatos({ posicao: 2, toques: [] }), at("17:30"))).toEqual({ kind: "cancel", reason: "toque_fora_de_ordem" });
    expect(decidir(fatos({ posicao: null }), at("17:30"))).toEqual({ kind: "cancel", reason: "toque_fora_de_ordem" });
  });
});
