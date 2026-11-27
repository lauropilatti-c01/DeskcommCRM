"use client";

import type { EscolhaAgendada, opcoesDaAgendada } from "@/lib/followup/c01-agendada-escolha";
import { Input } from "@/components/ui/input";
import { useT } from "@/hooks/i18n/useT";
import { missingSlots, slotKey } from "@/lib/channels/meta/build-components";
import { conteudoDoModelo } from "@/lib/channels/meta/conteudo-modelo";
import { renderTemplateBody, renderTemplatePreview } from "@/lib/channels/meta/render-template";
import { deriveTemplateContract, describeAddress } from "@/lib/channels/meta/template-contract";
import { PreviaDoModelo, rotuloDoSlot } from "./JanelaFechadaAviso";

export type { EscolhaAgendada };
export type OpcoesAgendamento = Awaited<ReturnType<typeof opcoesDaAgendada>>;
type Modelo = OpcoesAgendamento["modelos"][number];
type RefModelo = Pick<Modelo, "nome" | "idioma" | "contrato" | "channel_session_id">;
type RefSequencia = Pick<OpcoesAgendamento["sequencias"][number], "pointer_id" | "version_id">;
type Valores = Record<string, string>;
export type TipoDeAgendamento = "texto" | EscolhaAgendada["tipo"];

/** A identidade inclui a versão escolhida. Um item retirado do catálogo nunca cai em outro. */
export function referenciaModelo(modelo: RefModelo): string {
  return JSON.stringify([modelo.channel_session_id, modelo.nome, modelo.idioma, modelo.contrato]);
}
export function referenciaSequencia(fluxo: RefSequencia): string {
  return JSON.stringify([fluxo.pointer_id, fluxo.version_id]);
}

export function prepararModelo(modelo: Modelo, valores: Valores) {
  const meta = {
    name: modelo.nome,
    language: modelo.idioma,
    parameterFormat: modelo.parameter_format,
  };
  const contrato = deriveTemplateContract({
    name: modelo.nome,
    language: modelo.idioma,
    parameter_format: modelo.parameter_format,
    components: modelo.components,
  });
  const previa = renderTemplatePreview(modelo.components, valores, meta);
  const escolha: EscolhaAgendada = {
    tipo: "modelo",
    nome: modelo.nome,
    idioma: modelo.idioma,
    contrato: modelo.contrato,
    channel_session_id: modelo.channel_session_id,
    valores,
    conteudo: conteudoDoModelo(previa),
  };
  const texto = renderTemplateBody(modelo.components, valores, meta);
  const excedeuLimite = texto.length > 4096 || escolha.conteudo.length > 20_000;
  return {
    previa,
    excedeuLimite,
    escolha,
    slots: contrato.slots,
    completo: !!texto.trim() && !excedeuLimite && !missingSlots(contrato, valores).length,
  };
}

export function CamposModeloAgendado({
  modelo,
  valores,
  onChange,
}: {
  modelo: ReturnType<typeof prepararModelo>;
  valores: Valores;
  onChange: (valores: Valores) => void;
}) {
  const t = useT();
  return (
    <>
      {modelo.slots.map((slot) => {
        const chave = slotKey(slot.address, slot.key);
        const rotulo = rotuloDoSlot(
          { ...slot, onde: describeAddress(slot.address), valueKey: chave },
          t,
        );
        return (
          <label key={chave} className="block space-y-1 text-xs">
            <span>{rotulo}</span>
            <Input
              required
              maxLength={4096}
              value={valores[chave] ?? ""}
              onChange={(event) => onChange({ ...valores, [chave]: event.target.value })}
            />
          </label>
        );
      })}
      <PreviaDoModelo previa={modelo.previa} />
      {modelo.excedeuLimite && (
        <p role="alert" className="text-sm text-destructive">
          {t("O conteúdo do modelo ultrapassa o limite para agendamento.")}
        </p>
      )}
    </>
  );
}
