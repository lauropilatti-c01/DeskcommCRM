import { beforeEach, describe, expect, it, vi } from "vitest";

const enroll = vi.hoisted(() => vi.fn());
const origem = vi.hoisted(() => vi.fn());
const leitor = vi.hoisted(() => vi.fn());
vi.mock("./enroll", () => ({ enrollFollowupFlow: enroll }));
vi.mock("@/lib/atendimento/origem", () => ({ beginServiceAtOrigin: origem }));
vi.mock("./retorno-da-equipe", () => ({ leitorDeCompraDaEquipe: leitor }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: vi.fn() }));

import {
  decidirC01CP,
  desligarC01CP,
  donaNoComandoC01,
  estadoC01CP,
  ligarC01CP,
  rearmarControleC01,
} from "./c01-controle-pagamento-runtime";

const ORG = "00000000-0000-4000-8000-000000000001";
const CONV = "00000000-0000-4000-8000-000000000002";
const CONTATO = "00000000-0000-4000-8000-000000000003";
const DONA = "11111111-1111-4111-8111-111111111111";
const OUTRA = "22222222-2222-4222-8222-222222222222";
const ENR = "33333333-3333-4333-8333-333333333333";
const ENR_B = "44444444-4444-4444-8444-444444444444";
const PTR = "55555555-5555-4555-8555-555555555555";
const at = (s: string) => new Date(`2026-11-24T${s}:00-03:00`);
const iso = (s: string) => at(s).toISOString();

const grafo = (kind: string, n: number) => ({
  settings: { c01_acompanhamento: { version: 1, kind, activated_at: "2026-11-24T12:00:00Z" } },
  nodes: [{ id: "t", type: "trigger" }, ...Array.from({ length: n }, (_, i) => ({ id: `a${i}`, type: "action", config: { mode: "text" } })), { id: "f", type: "end" }],
  edges: ["t", ...Array.from({ length: n }, (_, i) => `a${i}`), "f"].slice(1).map((target, i, ts) => ({ source: i === 0 ? "t" : ts[i - 1], target })),
});
const FLUXOS = {
  controle: [{ id: PTR, name: "Controle", trigger_config: { kind: "manual", cancel_on_reply: true }, graph: grafo("controle", 2) }],
  pagamento: [{ id: PTR, name: "Pagamento", trigger_config: { kind: "manual", cancel_on_reply: true }, graph: grafo("pagamento", 2) }],
};
const marca = (over: Record<string, unknown> = {}) => ({
  ligado_por_user_id: DONA, ligado_em: iso("16:50"), pointer_id: PTR, enrollment_id: ENR, ciclo_em: iso("16:50"), ...over,
});
const contatoLivre = { is_blocked: false, ai_opt_out: false, force_human: false, is_anonymized: false, is_personal: false, is_merged_into: null };

type Q = { sql: string; params: unknown[] };
function banco(over: { conversa?: Record<string, unknown> | null; fluxos?: unknown[]; marcaGrava?: number; fatos?: Record<string, unknown>; toques?: unknown[]; dona?: Record<string, unknown> } = {}) {
  const feitas: Q[] = [];
  const conversa = over.conversa === null ? null : {
    contact_id: CONTATO, channel_session_id: null, status: "open", assignee_kind: "user", assigned_to_user_id: DONA,
    last_inbound_at: iso("16:00"), ultima_da_equipe: iso("16:50"), controle: null, pagamento: null, vivas: [], ...contatoLivre,
    ...over.conversa,
  };
  const db = {
    async query(sql: string, params: unknown[] = []) {
      feitas.push({ sql, params });
      const tag = /c01:controle-pagamento:([a-z-]+)/.exec(sql)?.[1];
      const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length });
      switch (tag) {
        case "conversa": return rows(conversa ? [conversa] : []);
        case "fluxo": return rows(over.fluxos ?? (params[1] === "pagamento" ? FLUXOS.pagamento : FLUXOS.controle));
        case "marca": return { rows: [], rowCount: over.marcaGrava ?? 1 };
        case "cancelar": return { rows: [], rowCount: 1 };
        case "tirar-marca": return { rows: [], rowCount: 1 };
        case "fatos": return rows(over.fatos ? [over.fatos] : []);
        case "toques": return rows(over.toques ?? []);
        case "dona": return rows(over.dona ? [over.dona] : []);
        default: throw new Error(`consulta inesperada: ${sql.slice(0, 80)}`);
      }
    },
  };
  const de = (tag: string) => feitas.filter((q) => q.sql.includes(`c01:controle-pagamento:${tag} `));
  return { db, feitas, de };
}
const admin = {} as never;
const ligar = (db: unknown, tipo: "controle" | "pagamento", userId = DONA, now = at("17:00")) =>
  ligarC01CP({ db: db as never, admin }, { organizationId: ORG, conversationId: CONV, userId, tipo, requestId: "r", now });

beforeEach(() => {
  enroll.mockReset().mockResolvedValue({ ok: true, enrollment: { id: ENR } });
  origem.mockReset().mockResolvedValue({ conversation_id: CONV });
  leitor.mockReset();
});

describe("ligar", () => {
  it("Controle pela dona: inscreve só este tipo de fluxo e grava a marca com a inscrição", async () => {
    const b = banco();
    expect(await ligar(b.db, "controle")).toEqual({ ok: true, situacao: "ligado" });
    expect(enroll).toHaveBeenCalledWith(admin, expect.objectContaining({ pointerId: PTR, contactId: CONTATO, c01Manual: "controle", actorUserId: DONA }));
    const [gravada] = b.de("marca");
    expect(gravada!.params[2]).toBe("c01_controle");
    expect(JSON.parse(gravada!.params[3] as string)).toMatchObject({ ligado_por_user_id: DONA, enrollment_id: ENR, pointer_id: PTR });
    // Grava só se a conversa continua com a mesma dona.
    expect(gravada!.params[4]).toBe(DONA);
  });

  it("o ciclo nasce nesta conversa: atendimento atual em outra conversa recusa", async () => {
    enroll.mockImplementation(async (_a, input) => {
      await input.resolveServiceBoundary();
      return { ok: true, enrollment: { id: ENR } };
    });
    origem.mockResolvedValue({ conversation_id: "outra-conversa" });
    expect(await ligar(banco().db, "controle")).toMatchObject({ ok: false, status: 409, code: "c01_conversa_nao_e_a_atual" });
  });

  it("conversa assumida por outra pessoa ou devolvida à IA: não liga", async () => {
    expect(await ligar(banco().db, "controle", OUTRA)).toMatchObject({ ok: false, code: "c01_nao_e_a_dona" });
    expect(await ligar(banco({ conversa: { assignee_kind: "ai", assigned_to_user_id: null } }).db, "controle")).toMatchObject({ ok: false, code: "c01_nao_e_a_dona" });
    expect(enroll).not.toHaveBeenCalled();
  });

  it("trava de passagem no contato: não liga e diz por quê", async () => {
    const r = await ligar(banco({ conversa: { force_human: true } }).db, "controle");
    expect(r).toMatchObject({ ok: false, code: "c01_contato_restrito" });
    expect(enroll).not.toHaveBeenCalled();
  });

  it("(c01.39) etiqueta não chamar no contato ou num negócio: não liga e diz por quê", async () => {
    const b = banco({ conversa: { nao_contatar: true } });
    expect(await ligar(b.db, "controle")).toEqual({
      ok: false, status: 409, code: "c01_nao_contatar",
      message: "Etiqueta não chamar: o envio automático fica desligado nesta conversa.", details: undefined,
    });
    expect(await ligar(b.db, "pagamento")).toMatchObject({ ok: false, code: "c01_nao_contatar" });
    expect(enroll).not.toHaveBeenCalled();
    // A leitura da conversa traz a etiqueta do contato e a de qualquer negócio dele.
    expect(b.de("conversa")[0]!.sql).toMatch(/'nao-contatar' = any\(c\.tags\) or exists \(select 1 from crm_leads nc_l/);
  });

  it("um acompanhamento vivo por contato: outro fluxo vivo recusa com o nome dele", async () => {
    const b = banco({ conversa: { vivas: [{ id: ENR_B, pointer_id: "p", nome: "Oferta", status: "active", next_eval_at: null, last_error: null }] } });
    expect(await ligar(b.db, "controle")).toMatchObject({ ok: false, status: 409, code: "c01_outro_acompanhamento", details: { fluxo: "Oferta" } });
    expect(enroll).not.toHaveBeenCalled();
  });

  it("Controle e Pagamento não convivem na mesma conversa", async () => {
    const vivo = [{ id: ENR, pointer_id: PTR, nome: "Controle", status: "active", next_eval_at: null, last_error: null }];
    expect(await ligar(banco({ conversa: { controle: marca(), vivas: vivo } }).db, "pagamento")).toMatchObject({ ok: false, code: "c01_outro_ligado" });
    expect(await ligar(banco({ conversa: { pagamento: marca(), vivas: vivo } }).db, "controle")).toMatchObject({ ok: false, code: "c01_outro_ligado" });
  });

  it("equipe devendo resposta: Pagamento recusa; Controle liga e espera a resposta (sem inscrição)", async () => {
    const devendo = { ultima_da_equipe: iso("15:00"), last_inbound_at: iso("16:00") };
    expect(await ligar(banco({ conversa: devendo }).db, "pagamento")).toMatchObject({ ok: false, code: "c01_equipe_deve_resposta" });
    const b = banco({ conversa: devendo });
    expect(await ligar(b.db, "controle")).toEqual({ ok: true, situacao: "aguarda_resposta" });
    expect(enroll).not.toHaveBeenCalled();
    expect(JSON.parse(b.de("marca")[0]!.params[3] as string)).toMatchObject({ enrollment_id: null, ciclo_em: null });
  });

  it("sem fluxo publicado: recusa com o motivo, sem inscrever", async () => {
    const r = await ligar(banco({ fluxos: [] }).db, "pagamento");
    expect(r).toMatchObject({ ok: false, status: 422, code: "c01_fluxo_indisponivel" });
    expect(enroll).not.toHaveBeenCalled();
  });

  it("conversa mudou de mão entre ler e gravar: cancela a inscrição recém-criada", async () => {
    const b = banco({ marcaGrava: 0 });
    expect(await ligar(b.db, "controle")).toMatchObject({ ok: false, code: "c01_nao_e_a_dona" });
    expect(b.de("cancelar").map((q) => q.params[1])).toEqual([ENR]);
  });
});

describe("desligar", () => {
  it("cancela só a inscrição daquela sequência e tira a marca", async () => {
    const b = banco({ conversa: { controle: marca(), pagamento: null } });
    const r = await desligarC01CP(b.db as never, { organizationId: ORG, conversationId: CONV, userId: OUTRA, tipo: "controle", now: at("17:10") });
    expect(r).toEqual({ ok: true, situacao: "desligado" });
    const cancelou = b.de("cancelar");
    expect(cancelou).toHaveLength(1);
    expect(cancelou[0]!.params.slice(0, 3)).toEqual([ORG, ENR, "manual"]);
    // Só inscrição viva: o que já saiu não volta e não é apagado.
    expect(cancelou[0]!.sql).toContain("status in ('active','waiting_reply','paused_handoff','paused_manual')");
    expect(b.de("tirar-marca")[0]!.params).toEqual([ORG, CONV, "c01_controle", iso("16:50")]);
  });

  it("sem marca: nada a cancelar", async () => {
    const b = banco();
    expect(await desligarC01CP(b.db as never, { organizationId: ORG, conversationId: CONV, userId: DONA, tipo: "pagamento", now: at("17:10") }))
      .toEqual({ ok: true, situacao: "desligado" });
    expect(b.de("cancelar")).toHaveLength(0);
  });
});

describe("rearmar o Controle", () => {
  const rearmar = (db: unknown, userId = DONA) =>
    rearmarControleC01({ db: db as never, admin }, { organizationId: ORG, conversationId: CONV, userId, requestId: "r", now: at("18:10") });
  const vivo = [{ id: ENR, pointer_id: PTR, nome: "Controle", status: "active", next_eval_at: iso("18:40"), last_error: null }];

  it("cliente escreveu e a dona respondeu: encerra o ciclo anterior como resposta e abre um novo", async () => {
    enroll.mockResolvedValue({ ok: true, enrollment: { id: ENR_B } });
    const b = banco({ conversa: { controle: marca(), vivas: vivo, last_inbound_at: iso("18:00") } });
    expect(await rearmar(b.db)).toBe("rearmado");
    expect(b.de("cancelar").map((q) => [q.params[1], q.params[2]])).toEqual([[ENR, "cancel_on_reply"]]);
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(JSON.parse(b.de("marca")[0]!.params[3] as string)).toMatchObject({ enrollment_id: ENR_B, ciclo_em: at("18:10").toISOString() });
  });

  it("outra bolha da vendedora sem mensagem nova do cliente: não cria par novo", async () => {
    const b = banco({ conversa: { controle: marca({ ciclo_em: iso("17:00") }), vivas: vivo, last_inbound_at: iso("16:00") } });
    expect(await rearmar(b.db)).toBe("nada");
    expect(enroll).not.toHaveBeenCalled();
  });

  it("resposta de outra pessoa: não rearma o Controle da dona", async () => {
    const b = banco({ conversa: { controle: marca(), last_inbound_at: iso("18:00"), assigned_to_user_id: OUTRA } });
    expect(await rearmar(b.db, OUTRA)).toBe("nada");
    expect(enroll).not.toHaveBeenCalled();
  });

  it("conversa encerrada logo depois da resposta: não abre ciclo (não reabre a conversa)", async () => {
    const b = banco({ conversa: { controle: marca(), vivas: vivo, last_inbound_at: iso("18:00"), status: "closed" } });
    expect(await rearmar(b.db)).toBe("nada");
    expect(enroll).not.toHaveBeenCalled();
    expect(b.de("cancelar")).toHaveLength(0);
  });

  it("vaga ocupada por outro fluxo: não rearma", async () => {
    enroll.mockResolvedValue({ ok: false, code: "conflict", status: 409, message: "x" });
    const b = banco({ conversa: { controle: marca(), last_inbound_at: iso("18:00") } });
    expect(await rearmar(b.db)).toBe("ocupado");
    expect(b.de("marca")).toHaveLength(0);
  });

  it("desligado entre a leitura e a gravação: cancela o ciclo recém-criado", async () => {
    enroll.mockResolvedValue({ ok: true, enrollment: { id: ENR_B } });
    const b = banco({ conversa: { controle: marca(), last_inbound_at: iso("18:00") }, marcaGrava: 0 });
    expect(await rearmar(b.db)).toBe("nada");
    expect(b.de("cancelar").map((q) => q.params[1])).toEqual([ENR_B]);
  });
});

describe("decisão do motor", () => {
  const config = { version: 1 as const, kind: "controle" as const, activated_at: "2026-11-24T12:00:00Z" };
  const escopo = { organizationId: ORG, contactId: CONTATO, enrollmentId: ENR };
  const fatos = (over: Record<string, unknown> = {}) => ({
    started_at: iso("16:50"), current_node_id: "a0", nodes: grafo("controle", 2).nodes, edges: grafo("controle", 2).edges,
    conversa_status: "open", assignee_kind: "user", assigned_to_user_id: DONA, marca: marca(),
    last_inbound_at: iso("16:00"), ultima_da_equipe: iso("16:50"), ...contatoLivre,
    lead_id: "lead-1", lead_status: "open", produto_chave: "prod", ...over,
  });

  it("isolamento: os fatos são lidos presos à inscrição e ao contato", async () => {
    const b = banco({ fatos: fatos() });
    await decidirC01CP(config, escopo, at("17:00"), { db: b.db as never, compra: leitor });
    expect(b.de("fatos")[0]!.params).toEqual([ORG, ENR, CONTATO, "c01_controle"]);
    expect(b.de("toques")[0]!.params).toEqual([ORG, ENR, "a0"]);
  });

  it("17h30: confere a compra antes de enviar; não comprou confirmado envia", async () => {
    leitor.mockResolvedValue({ status: "nao_comprou_confirmado", complete: true });
    const d = await decidirC01CP(config, escopo, at("17:30"), { db: banco({ fatos: fatos() }).db as never, compra: leitor });
    expect(d).toEqual({ kind: "send", touch: 1, transport: "text" });
    expect(leitor).toHaveBeenCalledWith(expect.objectContaining({ leadId: "lead-1", productKey: "prod" }));
  });

  it("comprou, em revisão, erro na fonte ou negócio ganho: não envia", async () => {
    const db = banco({ fatos: fatos() }).db as never;
    leitor.mockResolvedValueOnce({ status: "confirmado", complete: true });
    expect(await decidirC01CP(config, escopo, at("17:30"), { db, compra: leitor })).toEqual({ kind: "cancel", reason: "comprou" });
    leitor.mockResolvedValueOnce({ status: "revisao", complete: true });
    expect(await decidirC01CP(config, escopo, at("17:30"), { db, compra: leitor })).toEqual({ kind: "cancel", reason: "compra_em_revisao" });
    leitor.mockRejectedValueOnce(new Error("fonte fora"));
    expect(await decidirC01CP(config, escopo, at("17:30"), { db, compra: leitor })).toMatchObject({ kind: "defer", reason: "compra_em_coleta" });
    leitor.mockClear();
    const ganho = banco({ fatos: fatos({ lead_status: "won" }) }).db as never;
    expect(await decidirC01CP(config, escopo, at("17:30"), { db: ganho, compra: leitor })).toEqual({ kind: "cancel", reason: "comprou" });
    expect(leitor).not.toHaveBeenCalled();
  });

  it("assumida por outra pessoa depois de ligar: não envia", async () => {
    const d = await decidirC01CP(config, escopo, at("17:30"), { db: banco({ fatos: fatos({ assigned_to_user_id: OUTRA }) }).db as never, compra: leitor });
    expect(d).toEqual({ kind: "cancel", reason: "conversa_com_outra_pessoa" });
    expect(leitor).not.toHaveBeenCalled();
  });

  it("sem ativação aprovada no fluxo: não envia", async () => {
    const d = await decidirC01CP({ ...config, activated_at: null }, escopo, at("17:30"), { db: banco().db as never, compra: leitor });
    expect(d).toEqual({ kind: "cancel", reason: "ativacao_pendente" });
  });
});

describe("liberação da dona no envio", () => {
  const row = { tipo: "controle", marca: marca(), assignee_kind: "user", assigned_to_user_id: DONA, ...contatoLivre };
  it("só a inscrição da dona atual passa; assumida por outra ou com trava de passagem, não", async () => {
    expect(await donaNoComandoC01(banco({ dona: row }).db as never, { organizationId: ORG, enrollmentId: ENR })).toBe(true);
    expect(await donaNoComandoC01(banco({ dona: { ...row, assigned_to_user_id: OUTRA } }).db as never, { organizationId: ORG, enrollmentId: ENR })).toBe(false);
    expect(await donaNoComandoC01(banco({ dona: { ...row, force_human: true } }).db as never, { organizationId: ORG, enrollmentId: ENR })).toBe(false);
    expect(await donaNoComandoC01(banco().db as never, { organizationId: ORG, enrollmentId: ENR })).toBe(false);
  });
});

describe("estado para a tela", () => {
  it("sem fluxo: botão desabilitado com o motivo; ligado: mostra o próximo envio", async () => {
    const vivo = [{ id: ENR, pointer_id: PTR, nome: "Controle", status: "active", next_eval_at: iso("17:30"), last_error: "c01:ainda_nao_venceu" }];
    const b = banco({ conversa: { controle: marca(), vivas: vivo }, fluxos: [] });
    const [controle, pagamento] = (await estadoC01CP(b.db as never, { organizationId: ORG, conversationId: CONV, userId: DONA }))!;
    expect(controle).toMatchObject({ ligado: true, proximoEnvio: iso("17:30"), aguardaResposta: false });
    expect(pagamento).toMatchObject({ ligado: false, podeLigar: false });
    expect(pagamento!.motivo).toBeTruthy();
  });
});
