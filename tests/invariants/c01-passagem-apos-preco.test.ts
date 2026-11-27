/**
 * (C01, -c01.39) PEDIDO 8 NO TURNO INTEIRO: o preço e o link da página de oferta que a
 * consulta deste turno devolveu, aceitos pelo canal neste turno (na mesma bolha ou em
 * bolhas separadas), passam a conversa à fila da equipe no fim do turno, uma vez, sem
 * aviso ao lead, quando `settings.c01_passagem_apos_preco` está ligada.
 *
 * Contra Postgres real, com modelo, base externa e canal falsos (molde de
 * `c01-continuacao-ferramenta-sem-id.test.ts`). Links, valores e nomes são fictícios.
 */
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { tool } from "ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as Turno from "@/lib/agent-engine/agent/inbound-turn";
import type * as Fila from "@/lib/agent-engine/queue/queue";
import type * as Providers from "@/lib/agent-engine/edge/llm/providers";
import type * as Logger from "@/lib/agent-engine/obs/logger";
import type * as McpTools from "@/lib/agent-engine/edge/crm/mcp-tools";
import type { ChannelSendInput } from "@/lib/agent-engine/channel-adapter";
import type { ConfigOrigemC01 } from "@/lib/followup/c01-origem";

if (!process.env.TEST_DB_CONTAINER) throw new Error("Use test:db com banco descartável.");
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT}/postgres`,
  max: 2,
});

// Relógio fixo numa quinta às 12h de Brasília: a janela anti-ban não depende da hora do teste.
const AGORA = new Date("2026-07-30T15:00:00Z");
const ANTES = new Date(AGORA.getTime() - 5 * 60_000);
const CONEXAO = randomUUID();
const ENFASE = "enfase-ficticia";
const PAGINA = "https://pagina.exemplo.com.br/oferta-ficticia";
const SO_PRECO = "O plano sai por R$ 100 por mês.";
const SO_LINK = `Pode garantir por aqui: ${PAGINA}`;
const PRECO = `${SO_PRECO} ${SO_LINK}`;
const CONSULTA = { tabela: "agente_pagina", filtros: [{ coluna: "enfase_id", operador: "eq", valor: ENFASE }] };

vi.mock("@/lib/agent-engine/edge/crm/mcp-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof McpTools>()),
  buildMcpTurnTools: async () => ({
    tools: {
      crm_query_external_data: tool({
        description: "Consulta a base externa da organização.",
        inputSchema: z.object({ tabela: z.string(), filtros: z.array(z.record(z.string(), z.unknown())).optional() }),
        execute: async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                schema: "c01",
                tabela: "agente_pagina",
                conexao: { id: CONEXAO },
                linhas: [{ enfase_id: ENFASE, plano_id: "plano-ficticio", pode_afirmar: true, link_cartao: PAGINA, valor_parcela: 100 }],
              }),
            },
          ],
        }),
      }),
    },
    toolIds: ["crm_query_external_data"],
    cleanup: async () => {},
  }),
}));

let m: {
  turno: typeof Turno;
  fila: typeof Fila;
  fake: typeof Providers.createFakeRegistry;
  logger: typeof Logger.createLogger;
};
const USO = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const texto = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage: USO,
  warnings: [],
});
const chamada = (toolName: string, args: unknown) => ({
  content: [{ type: "tool-call" as const, toolCallId: randomUUID(), toolName, input: JSON.stringify(args) }],
  finishReason: { unified: "tool-calls" as const, raw: undefined },
  usage: USO,
  warnings: [],
});
const FECHAMENTO = JSON.stringify({
  commitments: [],
  objections: [],
  next_action: null,
  rolling_summary: "Pessoa pediu o preço; recebeu o valor e o link da página.",
  declaracao: { intencoes: [], promessas: [], nada_a_declarar: true },
});

beforeAll(async () => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("Rede externa proibida no teste.");
  });
  m = {
    turno: await import("@/lib/agent-engine/agent/inbound-turn"),
    fila: await import("@/lib/agent-engine/queue/queue"),
    fake: (await import("@/lib/agent-engine/edge/llm/providers")).createFakeRegistry,
    logger: (await import("@/lib/agent-engine/obs/logger")).createLogger,
  };
  await pool.query(
    `with v as (insert into playbook_versions (organization_id,layer,content) select null,'platform','Atendente fictício.' where not exists(select 1 from playbook_pointers where organization_id is null and layer='platform') returning id) insert into playbook_pointers(organization_id,layer,version_id) select null,'platform',id from v`,
  );
});
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await pool.end();
});

/** Uma organização nova por cenário: conversa com a IA, um negócio aberto da ênfase. */
async function cenario(
  chave: unknown,
  canal: { queued?: boolean; aoEnviar?: (ids: { contact: string; conv: string }) => Promise<void> } = {},
) {
  const ids = {
    org: randomUUID(), contact: randomUUID(), session: randomUUID(), conv: randomUUID(),
    agent: randomUUID(), version: randomUUID(), pipeline: randomUUID(), stage: randomUUID(), lead: randomUUID(),
  };
  const cfg: ConfigOrigemC01 = {
    enabled: true,
    organizationId: ids.org,
    tokenSha256: "a".repeat(64),
    signingKey: "b".repeat(40),
    offerConnectionId: CONEXAO,
    allowedKinds: ["oferta"],
  };
  vi.stubEnv("C01_ACOMPANHAMENTO_INTEGRATION", JSON.stringify(cfg));
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name,settings) values($1,$2,'Teste','Teste',$3)",
    [ids.org, `preco-${ids.org}`, JSON.stringify(chave === undefined ? {} : { c01_passagem_apos_preco: chave })],
  );
  await pool.query("insert into contacts(id,organization_id,name,phone_number) values($1,$2,'Pessoa fictícia','+5511999990002')", [ids.contact, ids.org]);
  await pool.query(
    "insert into channel_sessions(id,organization_id,waha_session_name,status,webhook_secret_encrypted) values($1,$2,$3,'WORKING','\\x00')",
    [ids.session, ids.org, `fake-${ids.session}`],
  );
  await pool.query("insert into crm_pipelines(id,organization_id,name,slug,settings) values($1,$2,'Funil','ficticio','{}')", [ids.pipeline, ids.org]);
  await pool.query(
    "insert into crm_stages(id,organization_id,pipeline_id,name,slug,position) values($1,$2,$3,'Aberto','aberto',1000)",
    [ids.stage, ids.org, ids.pipeline],
  );
  await pool.query(
    "insert into crm_leads(id,organization_id,pipeline_id,stage_id,contact_id,title,custom_fields) values($1,$2,$3,$4,$5,'Teste',$6)",
    [ids.lead, ids.org, ids.pipeline, ids.stage, ids.contact, JSON.stringify({ produto_chave: ENFASE })],
  );
  await pool.query(
    "insert into conversations(id,organization_id,contact_id,channel_session_id,status,is_group,last_inbound_at) values($1,$2,$3,$4,'ai_handling',false,$5)",
    [ids.conv, ids.org, ids.contact, ids.session, ANTES],
  );
  await pool.query(
    "insert into ai_agents(id,organization_id,name,system_prompt,kind) values($1,$2,'Agente fictício','Atendente fictício.','mcp_agent')",
    [ids.agent, ids.org],
  );
  await pool.query(
    "insert into ai_agent_versions(id,organization_id,agent_id,version_number,system_prompt,provider,model,channel_session_id,status,published_at,max_steps,tool_ids) values($1,$2,$3,1,'Atendente fictício.','anthropic','claude-sonnet-4-6',$4,'published',now(),8,array['crm_query_external_data'])",
    [ids.version, ids.org, ids.agent, ids.session],
  );
  await pool.query("update ai_agents set published_version_id=$1 where id=$2", [ids.version, ids.agent]);
  const enviados: string[] = [];
  let chamadasDoModelo = 0;

  /** Um turno para a mensagem `pedido` do lead; o modelo consulta e manda cada bolha de `corpos`. */
  async function turno(pedido: string, ...corpos: string[]) {
    const inbound = randomUUID();
    await pool.query(
      "insert into messages(id,organization_id,conversation_id,channel_session_id,contact_id,type,direction,status,body,sent_via,sent_at) values($1,$2,$3,$4,$5,'text','inbound','delivered',$6,'external_device',$7)",
      [inbound, ids.org, ids.conv, ids.session, ids.contact, pedido, ANTES],
    );
    const { job } = await m.fila.enqueueJob(pool, ids.org, {
      kind: "inbound_turn",
      leadId: ids.contact,
      payload: { conversation_id: ids.conv, contact_id: ids.contact, channel_session_id: ids.session, inbound_message_id: inbound, crm_event_id: randomUUID() },
      maxAttempts: 1,
    });
    const [claimed] = await m.fila.claimJobs(pool, { workerId: "preco-ficticio", maxConcurrency: 1 });
    if (!claimed || claimed.id !== job.id) throw new Error("Claim não corresponde ao cenário.");
    let etapa = 0;
    const model = async (options: { prompt: unknown }) => {
      chamadasDoModelo += 1;
      if (JSON.stringify(options.prompt).includes(m.turno.CHECKPOINT_INSTRUCTION)) return texto(FECHAMENTO);
      const n = etapa++;
      if (n === 0) return chamada("crm_query_external_data", CONSULTA);
      if (n <= corpos.length) return chamada("send_message", { body: corpos[n - 1] });
      return texto(FECHAMENTO);
    };
    const handler = m.turno.createInboundTurnHandler({
      crmCfg: { supabase: {} as never },
      llmCfg: { anthropicApiKey: "fake" } as never,
      knobs: {
        historyLimit: 10, maxContextTokens: 1000, notesIndexMaxTokens: 500, maxSteps: 8, queuedRetryDelayMs: 1000,
        breaker: { exactFailureWarn: 2, exactFailureBlock: 5, sameToolFailureWarn: 3, sameToolFailureHalt: 8, noProgressWarn: 3, noProgressBlock: 5 },
      },
      log: m.logger(),
      registry: m.fake(model as never),
      clock: () => AGORA,
      sleep: async () => {},
      channel: () =>
        ({
          channel: "ficticio",
          send: async (i: ChannelSendInput) => {
            const id = randomUUID(), key = randomUUID();
            enviados.push(i.body);
            // `queued`: a linha que o CRM segura com a sessão do canal fora, sem o provedor.
            await pool.query(
              "insert into messages(id,organization_id,conversation_id,channel_session_id,contact_id,type,direction,status,body,external_id,sent_at) values($1,$2,$3,$4,$5,'text','outbound',$6,$7,$8,now())",
              [id, ids.org, ids.conv, ids.session, ids.contact, canal.queued ? "queued" : "sent", i.body, `ficticio-${id}`],
            );
            await pool.query(
              "insert into send_ledger(id,organization_id,contact_id,job_id,seq,body_hash,status,crm_message_id) values($1,$2,$3,$4,$5,$6,$7,$8)",
              [key, ids.org, ids.contact, i.jobId, i.seq, createHash("sha256").update(i.body).digest("hex"), canal.queued ? "queued" : "accepted", id],
            );
            await canal.aoEnviar?.(ids);
            return { kind: canal.queued ? "queued" : "sent", idempotencyKey: key, messageId: id };
          },
          sessionHealth: async () => ({ healthy: true, status: "WORKING" }),
          capabilities: () => ({ freeform: true, media: true, audio: true }),
          costPerMessage: () => ({ currency: "BRL", cents: 0 }),
        }) as never,
    });
    await handler(claimed, pool, { workerId: "preco-ficticio" });
    await m.fila.completeJob(pool, job.id, "preco-ficticio");
  }

  async function estado() {
    const conversa = (await pool.query("select status,last_handoff_reason from conversations where id=$1", [ids.conv])).rows[0];
    const contato = (await pool.query("select force_human from contacts where id=$1", [ids.contact])).rows[0];
    const passagens = (
      await pool.query("select origem,motivo_codigo from passagens_de_atendimento where organization_id=$1", [ids.org])
    ).rows;
    const dono = (await pool.query("select assigned_to_user_id from conversations where id=$1", [ids.conv])).rows[0];
    return { conversa, contato, passagens, dono };
  }
  return { turno, estado, enviados, chamadas: () => chamadasDoModelo };
}

describe("(C01, -c01.39) passagem à equipe depois do preço com link", () => {
  it("chave ligada: preço com o link da consulta → conversa na fila, passagem critical_stage, nada a mais ao lead; a mensagem seguinte não gera turno", async () => {
    const c = await cenario({ enabled: true });
    await c.turno("Quanto custa?", PRECO);
    expect(c.enviados).toEqual([PRECO]);
    const e = await c.estado();
    expect(e.conversa).toEqual({ status: "pending", last_handoff_reason: "critical_stage" });
    expect(e.contato.force_human).toBe(true);
    expect(e.passagens).toEqual([{ origem: "runtime_nativo", motivo_codigo: "critical_stage" }]);
    expect(e.dono.assigned_to_user_id).toBeNull();

    const antes = c.chamadas();
    await c.turno("E dá para parcelar?", "não deveria sair");
    expect(c.chamadas()).toBe(antes);
    expect(c.enviados).toEqual([PRECO]);
  });

  it("chave desligada (padrão): o preço sai e a conversa continua com a IA", async () => {
    for (const chave of [undefined, { enabled: false }]) {
      const c = await cenario(chave);
      await c.turno("Quanto custa?", PRECO);
      expect(c.enviados).toEqual([PRECO]);
      const e = await c.estado();
      expect(e.conversa.status).toBe("ai_handling");
      expect(e.contato.force_human).toBe(false);
      expect(e.passagens).toEqual([]);
    }
  });

  it("chave ligada, preço numa bolha e link noutra, no mesmo turno: passa uma vez", async () => {
    const c = await cenario({ enabled: true });
    await c.turno("Quanto custa?", SO_PRECO, SO_LINK);
    expect(c.enviados).toEqual([SO_PRECO, SO_LINK]);
    const e = await c.estado();
    expect(e.conversa).toEqual({ status: "pending", last_handoff_reason: "critical_stage" });
    expect(e.passagens).toEqual([{ origem: "runtime_nativo", motivo_codigo: "critical_stage" }]);
  });

  it("chave ligada, link da consulta sem preço: não passa (achado da revisão)", async () => {
    const c = await cenario({ enabled: true });
    await c.turno("Me manda o link?", SO_LINK);
    expect(c.enviados).toEqual([SO_LINK]);
    const e = await c.estado();
    expect(e.conversa.status).toBe("ai_handling");
    expect(e.contato.force_human).toBe(false);
    expect(e.passagens).toEqual([]);
  });

  it("chave ligada, preço com link que o canal só segurou (queued): não passa", async () => {
    const c = await cenario({ enabled: true }, { queued: true });
    await c.turno("Quanto custa?", PRECO);
    expect(c.enviados).toEqual([PRECO]);
    const e = await c.estado();
    expect(e.conversa.status).toBe("ai_handling");
    expect(e.contato.force_human).toBe(false);
    expect(e.passagens).toEqual([]);
  });

  it("chave ligada, a conversa foi para a equipe no meio do turno: não passa de novo", async () => {
    const c = await cenario(
      { enabled: true },
      {
        aoEnviar: async ({ contact }) => {
          await pool.query("update contacts set force_human = true where id = $1", [contact]);
        },
      },
    );
    await c.turno("Quanto custa?", PRECO);
    expect(c.enviados).toEqual([PRECO]);
    expect((await c.estado()).passagens).toEqual([]);
  });

  it("chave ligada, resposta sem o link da consulta: não passa", async () => {
    const c = await cenario({ enabled: true });
    await c.turno("Quanto custa?", "O plano sai por R$ 100 por mês. Quer que eu te mande o link?");
    const e = await c.estado();
    expect(e.conversa.status).toBe("ai_handling");
    expect(e.passagens).toEqual([]);
  });
});
