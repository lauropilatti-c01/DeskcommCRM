import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendMessageHandler } from '@/app/api/v1/messages/_handler';
import { corpoDoEnvio } from '@/lib/agent-engine/edge/crm/send-message';
import { getLeadContext, MARCA_NAO_ENTREGUE } from '@/lib/agent-engine/edge/crm/get-lead-context';
import { statusUpdate } from '@/lib/channels/meta/status-update';
import type { HandlerCtx } from '@/lib/api/handlers/types';
import { criarDubleDoHandler } from '@/tests/helpers/duble-do-handler';

/**
 * (C01, mapa de casos de 03/11, item 26) Vídeo anexado que falhou ao enviar.
 *
 * No caso real, o envio do vídeo voltou `failed`/`meta_error`/"fetch failed"; o job foi
 * re-executado (LLM de novo), e o histórico dessa re-execução trazia o vídeo como "[video]"
 * enviado: a resposta foi "pode assistir com calma", sem vídeo nem link. Aqui a falha é
 * provocada (transporte que cai e webhook de recusa), e o que se prova é o que o modelo lê
 * depois dela. O negativo: vídeo entregue continua "[video]", sem marca (nada de link de reserva).
 */
const { assinar } = vi.hoisted(() => ({ assinar: vi.fn(async () => ({ data: { signedUrl: 'https://fixture.invalid/signed.mp4' }, error: null })) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ storage: { from: () => ({ createSignedUrl: assinar }) } }) }));
vi.mock('@/lib/audit', () => ({ audit: vi.fn(async () => {}) }));

const org = '11111111-1111-4111-8111-111111111111';
const conv = '22222222-2222-4222-8222-222222222222';
const contact = '33333333-3333-4333-8333-333333333333';
const session = '44444444-4444-4444-8444-444444444444';
const path = `${org}/${conv}/video-${'a'.repeat(64)}.mp4`;
const ctx: HandlerCtx = { organization_id: org, actor: { type: 'ai_agent', id: 'agent-engine', role: 'manager' }, requestId: 'fixture' };
const envioDoVideo = () => corpoDoEnvio({ tenantId: org, leadId: contact, jobId: 'job', seq: 2, conversationId: conv, body: '', media: { storagePath: path, mime: 'video/mp4', type: 'video' } } as never, 'receipt');
const conversation = {
  id: conv, organization_id: org, contact_id: contact, channel_session_id: session,
  is_group: false, group_chat_id: null, bot_silenced_until: null, provider_conversation_id: null,
  last_inbound_at: new Date(Date.now() - 3_600_000).toISOString(),
  contacts: { phone_number: '+5511999990000', wa_identity: null, wa_lid: null, is_blocked: false },
  channel_sessions: { id: session, organization_id: org, provider: 'meta_cloud', waha_session_name: null, status: 'WORKING', archived_at: null },
};

/** O banco como `getLeadContext` o lê: o contato e o histórico desta conversa. */
function bancoComHistorico(historico: Array<{ direction: 'inbound' | 'outbound'; type: string; body: string | null; status: string; media_storage_path?: string }>) {
  const base = Date.parse('2026-11-03T23:52:00Z');
  const linhas = historico.map((m, i) => ({
    media_url: null, media_storage_path: null, media_mime: null, media_derived_text: null,
    ...m, sent_at: new Date(base + i * 1000),
  }));
  return {
    query: async (sql: string) => {
      if (sql.includes('from contacts')) {
        return { rows: [{ name: 'Fixture', display_name: null, email: null, phone_number: '+5511999990000', tags: [], is_blocked: false, source: 'whatsapp', consent: null, is_anonymized: false }] };
      }
      // A consulta devolve do mais novo para o mais antigo; o leitor inverte.
      if (sql.includes('from messages')) return { rows: [...linhas].reverse() };
      return { rows: [] };
    },
  };
}

async function oQueOModeloLe(statusDoVideo: string): Promise<string[]> {
  const r = await getLeadContext(
    bancoComHistorico([
      { direction: 'inbound', type: 'text', body: 'quero saber do curso', status: 'delivered' },
      { direction: 'outbound', type: 'text', body: 'Te mando o vídeo do curso.', status: 'sent' },
      { direction: 'outbound', type: 'video', body: null, status: statusDoVideo, media_storage_path: path },
    ]) as never,
    {} as never,
    { tenantId: org, leadId: contact, conversationId: conv, fuso: 'America/Sao_Paulo' },
    { historyLimit: 20, maxTokens: 4_000 },
  );
  if (!r.ok) throw new Error('o contexto do turno falhou');
  return r.context.messages.map((m) => m.body);
}

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); assinar.mockClear(); });

describe('vídeo que falhou não aparece ao modelo como enviado', () => {
  it('falha provocada no transporte: a linha fica failed/meta_error/"fetch failed" e o transporte é chamado uma vez', async () => {
    vi.stubEnv('META_PHONE_NUMBER_ID', '0000000000000000');
    vi.stubEnv('META_SYSTEM_USER_TOKEN', 'fixture-token');
    // O que o Node devolve quando a conexão com a Graph cai: `TypeError: fetch failed`.
    const fetch = vi.fn(async () => { throw new TypeError('fetch failed'); });
    vi.stubGlobal('fetch', fetch);
    const { supabase } = criarDubleDoHandler({ conversation });
    const linha = await sendMessageHandler(supabase, ctx, envioDoVideo());
    expect(linha).toMatchObject({ status: 'failed', error_code: 'meta_error', error_message: 'fetch failed', type: 'video' });
    expect(fetch).toHaveBeenCalledTimes(1); // o handler não reenvia sozinho
  });

  it('depois da falha na hora, a re-execução lê o vídeo como envio que falhou, sem confirmação de entrega', async () => {
    const corpos = await oQueOModeloLe('failed');
    expect(MARCA_NAO_ENTREGUE).toBe('[ENVIO REGISTRADO COMO FALHOU: não há confirmação de entrega]');
    expect(corpos.at(-1)).toBe(`${MARCA_NAO_ENTREGUE} [video]`);
    expect(corpos[1]).toBe('Te mando o vídeo do curso.'); // o texto entregue não ganha marca
  });

  it('recusa que chega depois pelo webhook (download do anexo pela Meta) vale igual', async () => {
    const { status } = statusUpdate({ status: 'failed', errorCode: 131053, errorTitle: 'Media upload error' } as never, new Date().toISOString());
    expect(status).toBe('failed');
    expect((await oQueOModeloLe(status as string)).at(-1)).toBe(`${MARCA_NAO_ENTREGUE} [video]`);
  });

  it.each(['sent', 'delivered', 'read'])('negativo: vídeo %s continua "[video]", sem marca (nada pede o link de reserva)', async (s) => {
    const corpos = await oQueOModeloLe(s);
    expect(corpos.at(-1)).toBe('[video]');
    expect(corpos.join('\n')).not.toContain(MARCA_NAO_ENTREGUE);
  });
});
